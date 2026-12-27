import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";

import { resetActiveDistribution, setActiveDistribution } from "../distribution";
import type { RootContext, RootKind } from "../lib/orchestrator/root-context";
import * as updateChecker from "../lib/update-checker";
import type { Plugin, PluginCliCommand } from "../tools/setup/plugin";
import { PluginRegistry } from "../tools/setup/registry";
import * as artifactCmd from "./commands/artifact/artifact";
import * as launchCmd from "./commands/launch/launch";
import * as capCmd from "./commands/cap";
import * as companionCmd from "./commands/companion/companion";
import * as hubCmd from "./commands/companion/hub";
import * as completionCmd from "./commands/completion";
import * as configCmd from "./commands/config";
import * as doctorCmd from "./commands/doctor";
import * as frictionCmd from "./commands/friction";
import * as installCmd from "./commands/install";
import * as mcpCmd from "./commands/mcp";
import * as pluginCmd from "./commands/plugin/plugin";
import * as reportCmd from "./commands/report";
import * as sessionCmd from "./commands/session/prepare";
import * as sessionContextCmd from "./commands/session/context";
import * as studioCmd from "./commands/studio";
import * as triageCmd from "./commands/triage";
import * as updateCmd from "./commands/update";
import * as workflowCmd from "./commands/workflow/workflow";
import * as workingCmd from "./commands/working/working";
import * as unwrapCmd from "./commands/unwrap";
import * as wrapCmd from "./commands/wrap";
import { main, type MainDeps } from "./main";
import { channels } from "./print";

const BUILT_IN_COMMANDS = [
  "install",
  "plugin",
  "artifact",
  "workflow",
  "companion",
  "hub",
  "claude",
  "opencode",
  "pi",
  "agy",
  "report",
  "studio",
  "config",
  "doctor",
  "friction",
  "mcp",
  "cap",
  "update",
  "working",
  "wrap",
  "unwrap",
  "session",
  "triage",
  "completion",
];

describe("command gating", () => {
  const dispatched: string[] = [];
  const spies: Array<{ mockRestore: () => void }> = [];

  beforeEach(() => {
    setActiveDistribution({
      config: { runtime: "bun", version: "test" },
      registry: new PluginRegistry([]),
    });
    dispatched.length = 0;
    const record = (name: string) => async () => {
      dispatched.push(name);
    };
    spies.push(
      spyOn(updateCmd, "runUpdateCommand").mockImplementation(record("update")),
      spyOn(doctorCmd, "runDoctorCommand").mockImplementation(record("doctor")),
      spyOn(frictionCmd, "runFrictionCommand").mockImplementation(record("friction")),
      spyOn(companionCmd, "runCompanionCommand").mockImplementation(record("companion")),
      spyOn(hubCmd, "runHubCommand").mockImplementation(record("hub")),
      spyOn(completionCmd, "runCompletionCommand").mockImplementation(record("completion")),
      spyOn(configCmd, "runConfigCommand").mockImplementation(record("config")),
      spyOn(reportCmd, "runReportCommand").mockImplementation(record("report")),
      spyOn(sessionCmd, "runSessionCommand").mockImplementation(record("session")),
      spyOn(studioCmd, "runStudioCommand").mockImplementation(record("studio")),
      spyOn(triageCmd, "runTriageCommand").mockImplementation(record("triage")),
      spyOn(launchCmd, "runLaunchCommand").mockImplementation(async (runtime) => {
        dispatched.push(runtime);
      }),
      spyOn(artifactCmd, "runArtifactCommand").mockImplementation(record("artifact")),
      spyOn(workflowCmd, "runWorkflowCommand").mockImplementation(record("workflow")),
      spyOn(capCmd, "runCapCommand").mockImplementation(record("cap")),
      spyOn(workingCmd, "runWorkingCommand").mockImplementation(record("working")),
      spyOn(wrapCmd, "runWrapCommand").mockImplementation(record("wrap")),
      spyOn(unwrapCmd, "runUnwrapCommand").mockImplementation(record("unwrap")),
      spyOn(installCmd, "runInstallCommand").mockImplementation(async () => {
        dispatched.push("install");
        return true;
      }),
      spyOn(pluginCmd, "runPluginCommand").mockImplementation(record("plugin")),
      spyOn(mcpCmd, "runMcpCommand").mockImplementation(record("mcp")),
      spyOn(updateChecker, "scheduleBackgroundCheck").mockImplementation(async () => {}),
      spyOn(updateChecker, "showUpdateBannerIfAvailable").mockImplementation(async () => {}),
      spyOn(updateChecker, "enforceUpdateIfRequired").mockImplementation(async () => undefined),
    );
  });

  afterEach(() => {
    while (spies.length > 0) spies.pop()?.mockRestore();
    resetActiveDistribution();
  });

  function rootContextFor(kind: RootKind): RootContext {
    return {
      kind,
      origin: kind === "core" ? "none" : "local",
      linkedRepository: null,
      resolution: { match: null, ambiguousMatches: [], failures: [] },
    };
  }

  function recordingDeps(
    overrides: {
      companion?: string;
      installOk?: boolean;
      rootKind?: RootKind;
      runtimeDirectoryFails?: boolean;
    } = {},
  ) {
    const gateCalls: string[] = [];
    const deps: MainDeps = {
      ensureUnambiguousCompanion: async () => {
        gateCalls.push("companion");
        return overrides.companion;
      },
      inspectInstallPreflight: async () => {
        gateCalls.push("install");
        return overrides.installOk === false
          ? { ok: false, reason: "test preflight" }
          : { ok: true };
      },
      repairInstallState: async () => {
        gateCalls.push("repair");
      },
      hydrateDynamicPlugins: async () => {},
      resolveRootContext: async () => {
        gateCalls.push("root");
        return rootContextFor(overrides.rootKind ?? "core");
      },
      refreshRuntimeDirectory: async () => {
        if (overrides.runtimeDirectoryFails) throw new Error("acme refresh failure");
        return { changed: [] };
      },
    };
    return { gateCalls, deps };
  }

  function satisfiedPlan() {
    return {
      context: { kind: "core" as const, config: {} as never, fingerprint: "context" },
      fingerprint: "requirements",
      requirements: [],
      deferred: [],
    };
  }

  test("every built-in command dispatches through its declared gates", async () => {
    const errors: string[] = [];
    const errorSpy = spyOn(channels, "err").mockImplementation((...args: unknown[]) => {
      errors.push(args.join(" "));
    });
    try {
      for (const command of BUILT_IN_COMMANDS) {
        const { deps } = recordingDeps();
        await main(["node", "mate", command], deps);
      }
      expect([...dispatched].sort()).toEqual([...BUILT_IN_COMMANDS].sort());
      expect(errors.filter((line) => line.startsWith("mate: Unknown command"))).toEqual([]);
    } finally {
      errorSpy.mockRestore();
    }
  });

  test("`mate pi` hands everything after the command to the launch, behind the launch gates", async () => {
    const received: Array<{ runtime: string; args: string[]; directPassthrough?: boolean }> = [];
    spies.push(
      spyOn(launchCmd, "runLaunchCommand").mockImplementation(async (runtime, args, options) => {
        received.push({ runtime, args, directPassthrough: options?.directPassthrough });
      }),
    );
    const { gateCalls, deps } = recordingDeps();

    await main(["node", "mate", "pi", "--", "--model", "x"], deps);

    expect(received).toEqual([
      { runtime: "pi", args: ["--", "--model", "x"], directPassthrough: true },
    ]);
    expect(gateCalls).toContain("install");
    expect(gateCalls).toContain("companion");
  });

  test("`mate agy` hands everything after the command to the launch, behind the launch gates", async () => {
    const received: Array<{ runtime: string; args: string[]; directPassthrough?: boolean }> = [];
    spies.push(
      spyOn(launchCmd, "runLaunchCommand").mockImplementation(async (runtime, args, options) => {
        received.push({ runtime, args, directPassthrough: options?.directPassthrough });
      }),
    );
    const { gateCalls, deps } = recordingDeps();

    await main(["node", "mate", "agy", "--", "--model", "acme-model"], deps);

    expect(received).toEqual([
      { runtime: "agy", args: ["--", "--model", "acme-model"], directPassthrough: true },
    ]);
    expect(gateCalls).toContain("install");
    expect(gateCalls).toContain("companion");
  });

  test("`mate codex` is no agent launch: Codex is only detected", async () => {
    const { deps } = recordingDeps();
    const errorSpy = spyOn(channels, "err").mockImplementation(() => {});
    try {
      await main(["node", "mate", "codex"], deps);
    } finally {
      errorSpy.mockRestore();
    }

    expect(dispatched).not.toContain("codex");
  });

  test("`mate pi` stops at a refused companion gate", async () => {
    const { gateCalls, deps } = recordingDeps({ companion: "several companions match" });

    await main(["node", "mate", "pi"], deps);

    expect(gateCalls).toContain("companion");
    expect(dispatched).not.toContain("pi");
  });

  test("a runtime directory failure warns and still dispatches ordinary commands", async () => {
    const errors: string[] = [];
    const errorSpy = spyOn(channels, "err").mockImplementation((text) => {
      errors.push(text);
    });
    try {
      const { deps } = recordingDeps({ runtimeDirectoryFails: true });
      await main(["node", "mate", "doctor"], deps);
      expect(dispatched).toEqual(["doctor"]);
      expect(errors.some((line) => line.includes("warning") && line.includes("acme refresh"))).toBe(
        true,
      );
    } finally {
      errorSpy.mockRestore();
    }
  });

  test("a runtime directory failure blocks wrap, opencode, pi, agy and session", async () => {
    const errors: string[] = [];
    const errorSpy = spyOn(channels, "err").mockImplementation((text) => {
      errors.push(text);
    });
    try {
      for (const args of [["wrap"], ["opencode"], ["pi"], ["agy"], ["session", "prepare"]]) {
        process.exitCode = 0;
        const { deps } = recordingDeps({ runtimeDirectoryFails: true });
        await main(["node", "mate", ...args], deps);
        expect(process.exitCode).toBe(1);
      }
      expect(
        errors.filter((line) => line.includes("acme refresh failure") && !line.includes("warning")),
      ).toHaveLength(5);
      expect(dispatched).toEqual([]);
    } finally {
      errorSpy.mockRestore();
    }
  });

  test("an unknown option is refused before any gate", async () => {
    const errors: string[] = [];
    const errorSpy = spyOn(channels, "err").mockImplementation((text) => {
      errors.push(text);
    });
    try {
      for (const args of [
        ["update", "--chek"],
        ["artifact", "--companion", "/acme", "pending", "--jsn"],
      ]) {
        const { gateCalls, deps } = recordingDeps();
        process.exitCode = 0;
        await main(["node", "mate", ...args], deps);
        expect(process.exitCode).toBe(1);
        expect(gateCalls).toEqual([]);
      }
      expect(dispatched).toEqual([]);
      expect(errors.map((text) => text.split("\n")[0])).toEqual([
        "mate: Unknown option: --chek",
        "mate: Unknown option: --jsn",
      ]);
    } finally {
      errorSpy.mockRestore();
    }
  });

  test("only doctor loads plugins without reporting the failed ones", async () => {
    const reported: unknown[] = [];
    for (const command of ["doctor", "config"]) {
      const { deps } = recordingDeps();
      deps.hydrateDynamicPlugins = async (options) => {
        reported.push(options?.reportsFailures);
      };
      await main(["node", "mate", command], deps);
    }
    expect(reported).toEqual([false, undefined]);
  });

  test("doctor --frozen-plugins does not load local plugins", async () => {
    const { deps } = recordingDeps();
    const includeLocal: unknown[] = [];
    deps.hydrateDynamicPlugins = async (options) => {
      includeLocal.push(options?.includeLocal);
    };

    await main(["node", "mate", "doctor", "--json", "--frozen-plugins"], deps);

    expect(includeLocal).toEqual([false]);
  });

  for (const args of [
    ["plugin", "install", "@acme/tool"],
    ["install", "--yes"],
    ["install", "--yes", "--frozen-plugins"],
  ]) {
    test(`${args.join(" ")} loads no plugins before the install`, async () => {
      const { deps } = recordingDeps();
      let hydrated = false;
      deps.hydrateDynamicPlugins = async () => {
        hydrated = true;
      };

      await main(["node", "mate", ...args], deps);

      expect(dispatched).toEqual([args[0]]);
      expect(hydrated).toBe(false);
    });
  }

  test("report skips the background update check but keeps update enforcement", async () => {
    const { deps } = recordingDeps();

    await main(["node", "mate", "report"], deps);

    expect(dispatched).toEqual(["report"]);
    expect(updateChecker.scheduleBackgroundCheck).not.toHaveBeenCalled();
    expect(updateChecker.enforceUpdateIfRequired).toHaveBeenCalled();
  });

  test("workflow skips the background update check; done keeps update enforcement", async () => {
    const { deps } = recordingDeps();

    await main(["node", "mate", "workflow", "done", "acme-build", "acme-fix"], deps);

    expect(dispatched).toEqual(["workflow"]);
    expect(updateChecker.scheduleBackgroundCheck).not.toHaveBeenCalled();
    expect(updateChecker.enforceUpdateIfRequired).toHaveBeenCalled();
  });

  test("workflow next runs while an update is required, for the turn hooks", async () => {
    const enforce = spyOn(updateChecker, "enforceUpdateIfRequired").mockImplementation(
      async () => "update required",
    );
    spies.push(enforce);
    const { deps } = recordingDeps();

    await main(["node", "mate", "workflow", "next", "acme-fix", "--json"], deps);

    expect(dispatched).toEqual(["workflow"]);
    expect(enforce).not.toHaveBeenCalled();
    expect(updateChecker.scheduleBackgroundCheck).not.toHaveBeenCalled();
  });

  test("session context runs before the runtime refresh, plugin loading and update checks", async () => {
    const received: string[][] = [];
    spies.push(
      spyOn(sessionContextCmd, "runSessionContextCommand").mockImplementation(async (argv) => {
        received.push(argv);
        return null;
      }),
    );
    const calls: string[] = [];
    const { gateCalls, deps } = recordingDeps();
    deps.refreshRuntimeDirectory = async () => {
      calls.push("refresh");
      return { changed: [] };
    };
    deps.hydrateDynamicPlugins = async () => {
      calls.push("hydrate");
    };

    await main(["node", "mate", "session", "context", "--repo", "/work/acme-app", "--json"], deps);

    expect(received).toEqual([["--repo", "/work/acme-app", "--json"]]);
    expect(calls).toEqual([]);
    expect(gateCalls).toEqual([]);
    expect(dispatched).toEqual([]);
    expect(updateChecker.scheduleBackgroundCheck).not.toHaveBeenCalled();
    expect(updateChecker.showUpdateBannerIfAvailable).not.toHaveBeenCalled();
    expect(updateChecker.enforceUpdateIfRequired).not.toHaveBeenCalled();
  });

  test("triage runs with an enforced update, a failing runtime refresh and no companion", async () => {
    spies.push(
      spyOn(updateChecker, "enforceUpdateIfRequired").mockImplementation(
        async () => "update required",
      ),
    );
    const { gateCalls, deps } = recordingDeps({
      companion: "several companions match",
      installOk: false,
      runtimeDirectoryFails: true,
    });
    deps.hydrateDynamicPlugins = async () => {
      gateCalls.push("hydrate");
    };

    await main(["node", "mate", "triage", "--no-launch"], deps);

    expect(dispatched).toEqual(["triage"]);
    expect(gateCalls).toEqual([]);
    expect(updateChecker.enforceUpdateIfRequired).not.toHaveBeenCalled();
    expect(process.exitCode || 0).toBe(0);
  });

  test("completion runs without a gate, plugins or an update check", async () => {
    const { gateCalls, deps } = recordingDeps({
      companion: "several companions match",
      installOk: false,
    });
    deps.hydrateDynamicPlugins = async () => {
      gateCalls.push("hydrate");
    };

    for (const subcommand of ["install", "uninstall", "print"]) {
      await main(["node", "mate", "completion", subcommand, "zsh"], deps);
    }

    expect(dispatched).toEqual(["completion", "completion", "completion"]);
    expect(gateCalls).toEqual([]);
    expect(updateChecker.showUpdateBannerIfAvailable).not.toHaveBeenCalled();
    expect(updateChecker.enforceUpdateIfRequired).not.toHaveBeenCalled();
  });

  test("a failed runtime refresh stops completion install only", async () => {
    const errorSpy = spyOn(channels, "err").mockImplementation(() => {});
    try {
      const { deps } = recordingDeps({ runtimeDirectoryFails: true });
      await main(["node", "mate", "completion", "print", "zsh"], deps);
      await main(["node", "mate", "completion", "uninstall", "zsh"], deps);
      expect(dispatched).toEqual(["completion", "completion"]);
      expect(process.exitCode ?? 0).toBe(0);

      await main(["node", "mate", "completion", "install", "zsh"], deps);
      expect(dispatched).toHaveLength(2);
      expect(process.exitCode).toBe(1);
    } finally {
      errorSpy.mockRestore();
    }
  });

  test("forwards studio subcommand arguments", async () => {
    const received: string[][] = [];
    const studio = spyOn(studioCmd, "runStudioCommand").mockImplementation(async (argv = []) => {
      received.push(argv);
    });
    spies.push(studio);

    await main(
      ["node", "mate", "studio", "serve", "--port", "4180", "--host", "0.0.0.0"],
      recordingDeps().deps,
    );

    expect(received).toEqual([["serve", "--port", "4180", "--host", "0.0.0.0"]]);
  });

  test("update and doctor dispatch without companion selection or install preflight", async () => {
    for (const command of ["update", "doctor"]) {
      const { gateCalls, deps } = recordingDeps({
        companion: "several companions match",
        installOk: false,
      });
      await main(["node", "mate", command], deps);
      expect(gateCalls).toEqual([]);
    }
    expect(dispatched).toEqual(["update", "doctor"]);
  });

  test("update asks for no update notice and doctor does", async () => {
    await main(["node", "mate", "update"], recordingDeps().deps);
    expect(updateChecker.showUpdateBannerIfAvailable).not.toHaveBeenCalled();

    await main(["node", "mate", "doctor"], recordingDeps().deps);
    expect(updateChecker.showUpdateBannerIfAvailable).toHaveBeenCalledTimes(1);
  });

  test("the retired workspace namespace is rejected as an unknown command", async () => {
    const errors: string[] = [];
    const errorSpy = spyOn(channels, "err").mockImplementation((...args: unknown[]) => {
      errors.push(args.join(" "));
    });
    try {
      for (const argv of [["workspace"], ["workspace", "list"], ["workspace", "materialize"]]) {
        const { gateCalls, deps } = recordingDeps({
          companion: "several companions match",
          installOk: false,
        });
        process.exitCode = 0;
        await main(["node", "mate", ...argv], deps);
        expect(gateCalls).toEqual([]);
        expect(process.exitCode).toBe(1);
      }
      expect(dispatched).toEqual([]);
      expect(errors.filter((line) => line.startsWith("mate: Unknown command"))).toEqual([
        "mate: Unknown command: workspace\nRun `mate help` for all commands.",
        "mate: Unknown command: workspace\nRun `mate help` for all commands.",
        "mate: Unknown command: workspace\nRun `mate help` for all commands.",
      ]);
    } finally {
      errorSpy.mockRestore();
    }
  });

  test("mate help with a mistyped subcommand lists the group's commands, as the command itself does", async () => {
    const errors: string[] = [];
    const errorSpy = spyOn(channels, "err").mockImplementation((...args: unknown[]) => {
      errors.push(Bun.stripANSI(args.join(" ")));
    });
    try {
      const { deps } = recordingDeps();
      await main(["node", "mate", "help", "companion", "lnik"], deps);
    } finally {
      errorSpy.mockRestore();
    }
    const text = errors.join("\n");
    expect(text).toStartWith(
      "mate: Unknown companion command: lnik\nDid you mean `mate companion link`?",
    );
    expect(text).toContain("  mate companion link ");
    expect(text).not.toContain("Set up, link and maintain companions.");
    expect(process.exitCode).toBe(1);
  });

  test("working cleanup dispatches without companion selection, install preflight, or root gating", async () => {
    const { gateCalls, deps } = recordingDeps({
      companion: "several companions match",
      installOk: false,
    });
    await main(["node", "mate", "working", "cleanup"], deps);
    expect(gateCalls).toEqual([]);
    expect(dispatched).toEqual(["working"]);
  });

  test("friction on, off, status and mark run without companion selection or install preflight", async () => {
    for (const subcommand of ["on", "off", "status", "mark"]) {
      const { gateCalls, deps } = recordingDeps({
        companion: "several companions match",
        installOk: false,
      });
      await main(["node", "mate", "friction", subcommand], deps);
      expect(gateCalls).toEqual([]);
    }
    expect(dispatched).toEqual(["friction", "friction", "friction", "friction"]);
  });

  test("friction list keeps companion selection and install preflight", async () => {
    const { gateCalls, deps } = recordingDeps();
    await main(["node", "mate", "friction", "list"], deps);
    expect(gateCalls).toEqual(["companion", "install"]);
  });

  test("friction report runs while an update is required and installation is incomplete", async () => {
    spies.push(
      spyOn(updateChecker, "enforceUpdateIfRequired").mockImplementation(
        async () => "update required",
      ),
    );
    const { gateCalls, deps } = recordingDeps({ installOk: false });
    await main(["node", "mate", "friction", "report", "F-acme"], deps);
    expect(gateCalls).toEqual(["companion"]);
    expect(dispatched).toEqual(["friction"]);
  });

  test("friction list --json prints an error document when a gate blocks it", async () => {
    const output = spyOn(console, "log").mockImplementation(() => {});
    spies.push(
      output,
      spyOn(channels, "err").mockImplementation(() => {}),
    );
    const { deps } = recordingDeps({ installOk: false });
    await main(["node", "mate", "friction", "list", "--json"], deps);
    expect(dispatched).toEqual([]);
    expect(process.exitCode).toBe(1);
    expect(output.mock.calls.map(([line]) => JSON.parse(String(line)))).toMatchObject([
      { kind: "error", version: 1, error: { code: "PREFLIGHT_FAILED" } },
    ]);
  });

  test("wrap declares companion selection and install preflight", async () => {
    const { gateCalls, deps } = recordingDeps();
    await main(["node", "mate", "wrap"], deps);
    expect(gateCalls).toEqual(["companion", "install"]);
    expect(dispatched).toEqual(["wrap"]);
  });

  test("plugin install --user runs from a folder with no companion", async () => {
    const { gateCalls, deps } = recordingDeps({ companion: "no companion matches this folder" });
    await main(["node", "mate", "plugin", "install", "--user", "@acme/notes"], deps);
    expect(gateCalls).toEqual([]);
    expect(dispatched).toEqual(["plugin"]);
  });

  test("wrap asks past a recorded answer and forwards an explicit companion", async () => {
    const calls: Array<[string, unknown]> = [];
    const { deps } = recordingDeps();
    deps.ensureUnambiguousCompanion = async (cwd = "", options = {}) => {
      calls.push([cwd, options]);
      return undefined;
    };

    await main(["node", "mate", "wrap", "--companion", "/tmp/companion-a"], deps);

    expect(calls).toHaveLength(1);
    expect(calls[0]![1]).toEqual({ ignoreProjection: true, companion: "/tmp/companion-a" });
  });

  test("artifact and workflow hand --companion to the gate and drop it from the arguments", async () => {
    const options: unknown[] = [];
    const { deps } = recordingDeps();
    deps.ensureUnambiguousCompanion = async (_cwd, given = {}) => {
      options.push(given);
      return undefined;
    };

    await main(
      ["node", "mate", "artifact", "submit", "acme-change", "--companion", "/tmp/acme-b", "--json"],
      deps,
    );
    await main(
      ["node", "mate", "workflow", "--companion=/tmp/acme-b", "next", "acme-change"],
      deps,
    );

    expect(options).toEqual([
      { companion: "/tmp/acme-b", sessionRepository: true },
      { companion: "/tmp/acme-b", sessionRepository: true },
    ]);
    expect(artifactCmd.runArtifactCommand).toHaveBeenCalledWith("submit", [
      "acme-change",
      "--json",
    ]);
    expect(workflowCmd.runWorkflowCommand).toHaveBeenCalledWith("next", ["acme-change"]);
  });

  test("--companion without a path exits 1 before any gate", async () => {
    spies.push(spyOn(channels, "err").mockImplementation(() => {}));
    for (const command of ["artifact", "workflow"]) {
      const { gateCalls, deps } = recordingDeps();
      await main(["node", "mate", command, "next", "acme-change", "--companion"], deps);
      expect(gateCalls).toEqual([]);
      expect(process.exitCode).toBe(1);
    }
    expect(dispatched).toEqual([]);
  });

  /**
   * A recovery path: it withdraws what a wrap placed and consults neither a
   * companion nor an installation, so gating it on either would lock a user out
   * of the one command that lifts the launch refusal.
   */
  test("unwrap dispatches without companion selection or install preflight", async () => {
    const { gateCalls, deps } = recordingDeps({
      companion: "several companions match",
      installOk: false,
    });
    await main(["node", "mate", "unwrap"], deps);
    expect(gateCalls).toEqual([]);
    expect(dispatched).toEqual(["unwrap"]);
  });

  test("wrap blocked by companion selection never dispatches", async () => {
    const { deps } = recordingDeps({ companion: "several companions match" });
    await main(["node", "mate", "wrap"], deps);
    expect(dispatched).toEqual([]);
  });

  test("companion setup, link, list, and unknown subcommands dispatch without companion selection or preflight", async () => {
    for (const subcommand of ["setup", "link", "list", "nope"]) {
      const { gateCalls, deps } = recordingDeps({
        companion: "several companions match",
        installOk: false,
      });
      await main(["node", "mate", "companion", subcommand], deps);
      expect(gateCalls).toEqual(["root"]);
    }
    expect(dispatched).toEqual(["companion", "companion", "companion", "companion"]);
  });

  test("companion subcommands are blocked in a hub root", async () => {
    const errors: string[] = [];
    const errorSpy = spyOn(channels, "err").mockImplementation((...args: unknown[]) => {
      errors.push(args.join(" "));
    });
    try {
      for (const subcommand of ["setup", "link", "list", "open", "tui"]) {
        const { gateCalls, deps } = recordingDeps({ rootKind: "hub" });
        process.exitCode = 0;
        await main(["node", "mate", "companion", subcommand], deps);
        expect(gateCalls).toEqual(["root"]);
        expect(process.exitCode).toBe(1);
      }
      expect(dispatched).toEqual([]);
      expect(errors.join("\n")).toContain("hub");
    } finally {
      errorSpy.mockRestore();
    }
  });

  test("hub, install, plugin, and doctor still dispatch in a hub root", async () => {
    for (const argv of [["hub", "sync"], ["install"], ["plugin", "install"], ["doctor"]]) {
      const { deps } = recordingDeps({ rootKind: "hub" });
      await main(["node", "mate", ...argv], deps);
    }
    expect(dispatched).toEqual(["hub", "install", "plugin", "doctor"]);
  });

  test("hub commands are blocked in a companion root", async () => {
    const errors: string[] = [];
    const errorSpy = spyOn(channels, "err").mockImplementation((...args: unknown[]) => {
      errors.push(args.join(" "));
    });
    try {
      const { gateCalls, deps } = recordingDeps({ rootKind: "companion" });
      await main(["node", "mate", "hub", "sync"], deps);
      expect(gateCalls).toEqual(["root"]);
      expect(process.exitCode).toBe(1);
      expect(dispatched).toEqual([]);
      expect(errors.join("\n")).toContain("companion root");
    } finally {
      errorSpy.mockRestore();
    }
  });

  test("companion subcommands dispatch when the root is a companion", async () => {
    for (const subcommand of ["setup", "link", "list"]) {
      const { deps } = recordingDeps({ rootKind: "companion" });
      await main(["node", "mate", "companion", subcommand], deps);
    }
    expect(dispatched).toEqual(["companion", "companion", "companion"]);
  });

  test("hub commands dispatch without companion selection or install preflight", async () => {
    const { gateCalls, deps } = recordingDeps({
      companion: "several companions match",
      installOk: false,
    });
    await main(["node", "mate", "hub", "init"], deps);
    expect(gateCalls).toEqual(["root"]);
    expect(dispatched).toEqual(["hub"]);
  });

  test("companion open dispatches without companion selection even when ambiguous", async () => {
    // companion: "several companions match" stands in for an ambiguous link without a TTY.
    const { gateCalls, deps } = recordingDeps({
      companion: "several companions match",
      installOk: false,
    });
    await main(["node", "mate", "companion", "open"], deps);
    expect(gateCalls).toEqual(["root"]);
    expect(dispatched).toEqual(["companion"]);
  });

  test("workspace preparation dispatches without companion selection or install preflight", async () => {
    const { gateCalls, deps } = recordingDeps({
      companion: "several companions match",
      installOk: false,
    });
    await main(["node", "mate", "companion", "open", "--no-open", "--json"], deps);
    expect(gateCalls).toEqual(["root"]);
    expect(dispatched).toEqual(["companion"]);
  });

  test("companion tui and sync require an unambiguous companion but no install", async () => {
    for (const subcommand of ["tui", "sync"]) {
      const { gateCalls, deps } = recordingDeps({ companion: "several companions match" });
      process.exitCode = 0;
      await main(["node", "mate", "companion", subcommand], deps);
      expect(gateCalls).toEqual(["root", "companion"]);
      expect(process.exitCode).toBe(1);
    }
    expect(dispatched).toEqual([]);
  });

  test("workflow carries the gates of artifact", async () => {
    const { gateCalls, deps } = recordingDeps();
    await main(["node", "mate", "workflow", "steps", "apply", "--json"], deps);
    expect(gateCalls).toEqual(["companion", "install"]);
    expect(dispatched).toEqual(["workflow"]);
  });

  test("an ambiguous companion blocks workflow before it resolves a stage", async () => {
    const { gateCalls, deps } = recordingDeps({ companion: "several companions match" });
    await main(["node", "mate", "workflow", "done", "apply", "acme-fix"], deps);
    expect(gateCalls).toEqual(["companion"]);
    expect(dispatched).toEqual([]);
    expect(process.exitCode).toBe(1);
  });

  test("launch commands run companion selection before the install preflight", async () => {
    const { gateCalls, deps } = recordingDeps();
    await main(["node", "mate", "claude"], deps);
    expect(gateCalls).toEqual(["companion", "install"]);
    expect(dispatched).toEqual(["claude"]);
  });

  test("an ambiguous companion still blocks launch commands", async () => {
    const { gateCalls, deps } = recordingDeps({ companion: "several companions match" });
    await main(["node", "mate", "claude"], deps);
    expect(gateCalls).toEqual(["companion"]);
    expect(dispatched).toEqual([]);
    expect(process.exitCode).toBe(1);
  });

  test("an unknown command fails fast before any gate", async () => {
    const errors: string[] = [];
    const errorSpy = spyOn(channels, "err").mockImplementation((...args: unknown[]) => {
      errors.push(args.join(" "));
    });
    try {
      const { gateCalls, deps } = recordingDeps();
      await main(["node", "mate", "foobbar"], deps);
      expect(errors).toEqual(["mate: Unknown command: foobbar\nRun `mate help` for all commands."]);
      expect(gateCalls).toEqual([]);
      expect(dispatched).toEqual([]);
      expect(process.exitCode).toBe(1);
    } finally {
      errorSpy.mockRestore();
    }
  });

  test("config and companion list dispatch when installation is incomplete", async () => {
    for (const argv of [["config"], ["companion", "list"]]) {
      const { gateCalls, deps } = recordingDeps({ installOk: false });
      await main(["node", "mate", ...argv], deps);
      expect(gateCalls).not.toContain("install");
    }
    expect(dispatched).toEqual(["config", "companion"]);
  });

  test("report is blocked when installation is incomplete", async () => {
    const output = spyOn(console, "log").mockImplementation(() => {});
    try {
      const { gateCalls, deps } = recordingDeps({ installOk: false });
      await main(["node", "mate", "report"], deps);
      expect(gateCalls).toEqual(["install"]);
      expect(dispatched).toEqual([]);
      expect(process.exitCode).toBe(1);
      expect(output.mock.calls).toHaveLength(1);
      expect(JSON.parse(String(output.mock.calls[0]![0]))).toMatchObject({
        kind: "error",
        version: 1,
        error: { code: "PREFLIGHT_FAILED" },
      });
    } finally {
      output.mockRestore();
    }
  });

  test("install-gated commands are blocked when installation is incomplete", async () => {
    const errors: string[] = [];
    const errorSpy = spyOn(channels, "err").mockImplementation((...args: unknown[]) => {
      errors.push(args.join(" "));
    });
    try {
      const { gateCalls, deps } = recordingDeps({ installOk: false });
      await main(["node", "mate", "claude"], deps);
      expect(gateCalls).toEqual(["companion", "install"]);
      expect(dispatched).toEqual([]);
      expect(process.exitCode).toBe(1);
      expect(errors.join("\n")).toContain("install");
    } finally {
      errorSpy.mockRestore();
    }
  });

  test("a preflight that install cannot fix prints its own remedy and repairs nothing", async () => {
    const { gateCalls, deps } = recordingDeps();
    deps.inspectInstallPreflight = async () => {
      gateCalls.push("install");
      return { ok: false, reason: "acme settings are missing", installCannotFix: true };
    };
    const errors: string[] = [];
    const errorSpy = spyOn(channels, "err").mockImplementation((line: string) => {
      errors.push(line);
    });
    try {
      await main(["node", "mate", "claude"], deps);
      expect(gateCalls).toEqual(["companion", "install"]);
      expect(dispatched).toEqual([]);
      expect(process.exitCode).toBe(1);
      expect(errors.join("\n")).toContain("acme settings are missing");
      expect(errors.join("\n")).not.toContain("mate install");
    } finally {
      errorSpy.mockRestore();
    }
  });

  test("repairs recoverable installation state once before dispatch", async () => {
    const { gateCalls, deps } = recordingDeps();
    let inspections = 0;
    deps.inspectInstallPreflight = async () => {
      gateCalls.push("install");
      inspections++;
      return inspections === 1
        ? { ok: false, reason: "stale state", plan: satisfiedPlan() }
        : { ok: true };
    };
    const stderrSpy = spyOn(process.stderr, "write").mockImplementation(() => true);

    try {
      await main(["node", "mate", "report"], deps);
      expect(gateCalls).toEqual(["install", "repair", "install"]);
      expect(dispatched).toEqual(["report"]);
      expect(stderrSpy).toHaveBeenCalledWith("mate: repaired installation state; continuing.\n");
      expect(process.exitCode).toBe(0);
    } finally {
      stderrSpy.mockRestore();
    }
  });

  test("refuses with the first reason when reinspection still fails", async () => {
    const { gateCalls, deps } = recordingDeps();
    let inspections = 0;
    deps.inspectInstallPreflight = async () => {
      gateCalls.push("install");
      inspections++;
      return {
        ok: false,
        reason: inspections === 1 ? "first preflight reason" : "second preflight reason",
        plan: satisfiedPlan(),
      };
    };
    const errors: string[] = [];
    const errorSpy = spyOn(channels, "err").mockImplementation((...args: unknown[]) => {
      errors.push(args.join(" "));
    });

    try {
      await main(["node", "mate", "report"], deps);
      expect(gateCalls).toEqual(["install", "repair", "install"]);
      expect(dispatched).toEqual([]);
      expect(errors).toContain(
        "mate: first preflight reason\nRun `mate install` before continuing.",
      );
      expect(errors.join("\n")).not.toContain("second preflight reason");
      expect(process.exitCode).toBe(1);
    } finally {
      errorSpy.mockRestore();
    }
  });

  test("refuses instead of propagating a throwing repair", async () => {
    const { gateCalls, deps } = recordingDeps();
    deps.inspectInstallPreflight = async () => {
      gateCalls.push("install");
      return { ok: false, reason: "stale state", plan: satisfiedPlan() };
    };
    let repairs = 0;
    deps.repairInstallState = async () => {
      repairs++;
      throw new Error("write failed");
    };
    const errors: string[] = [];
    const errorSpy = spyOn(channels, "err").mockImplementation((...args: unknown[]) => {
      errors.push(args.join(" "));
    });

    try {
      await expect(main(["node", "mate", "report"], deps)).resolves.toBeUndefined();
      expect(repairs).toBe(1);
      expect(gateCalls).toEqual(["install"]);
      expect(dispatched).toEqual([]);
      expect(errors[0]).toBe("mate: stale state\nRun `mate install` before continuing.");
      expect(process.exitCode).toBe(1);
    } finally {
      errorSpy.mockRestore();
    }
  });

  test("an enforced update still blocks normal commands", async () => {
    const enforce = spyOn(updateChecker, "enforceUpdateIfRequired").mockImplementation(
      async () => "update required",
    );
    spies.push(enforce);
    const { gateCalls, deps } = recordingDeps();
    await main(["node", "mate", "report"], deps);
    expect(process.exitCode).toBe(1);
    expect(gateCalls).toEqual([]);
    expect(dispatched).toEqual([]);
  });

  test("recovery commands bypass an enforced update", async () => {
    const enforce = spyOn(updateChecker, "enforceUpdateIfRequired").mockImplementation(
      async () => "update required",
    );
    spies.push(enforce);
    const { deps } = recordingDeps();
    await main(["node", "mate", "update"], deps);
    await main(["node", "mate", "companion", "setup"], deps);
    expect(enforce).not.toHaveBeenCalled();
    expect(dispatched).toEqual(["update", "companion"]);
  });

  test("help and version bypass every gate", async () => {
    const logSpy = spyOn(console, "log").mockImplementation(() => {});
    try {
      const { gateCalls, deps } = recordingDeps({
        companion: "several companions match",
        installOk: false,
      });
      for (const command of ["help", "--help", "-h"]) {
        await main(["node", "mate", command], deps);
      }
      await main(["node", "mate", "--version"], deps);
      expect(gateCalls).toEqual([]);
      expect(dispatched).toEqual([]);
    } finally {
      logSpy.mockRestore();
    }
  });

  test("a help request after a built-in command prints usage and runs no gate or command", async () => {
    const printed: string[] = [];
    const logSpy = spyOn(console, "log").mockImplementation((...args: unknown[]) => {
      printed.push(args.join(" "));
    });
    try {
      const { gateCalls, deps } = recordingDeps({ rootKind: "companion" });
      await main(["node", "mate", "companion", "sync", "--help"], deps);
      await main(["node", "mate", "artifact", "submit", "acme-login", "-h"], deps);
      // These two run before every gate; their help is still the usage.
      await main(["node", "mate", "triage", "--help"], deps);
      await main(["node", "mate", "session", "context", "--help"], deps);
      expect(gateCalls).toEqual([]);
      expect(dispatched).toEqual([]);
      expect(printed).toHaveLength(4);
      expect(process.exitCode ?? 0).toBe(0);

      // A failed runtime refresh, fatal for `wrap` itself, does not block its help.
      const errorSpy = spyOn(channels, "err").mockImplementation(() => {});
      deps.refreshRuntimeDirectory = async () => {
        throw new Error("read-only");
      };
      await main(["node", "mate", "wrap", "--help"], deps);
      errorSpy.mockRestore();
      expect(printed).toHaveLength(5);
      expect(process.exitCode ?? 0).toBe(0);

      for (const args of [
        ["workflow", "--help"],
        ["workflow", "help"],
        ["workflow", "--companion", "/work/acme-companion", "help"],
        ["workflow", "done", "-h"],
        ["plugin", "install", "--help"],
        ["artifact", "--companion", "/work/acme-companion", "publish", "--help"],
        ["workflow", "--companion=/work/acme-companion", "done", "--help"],
        ["workflow", "--companion", "/work/acme-companion", "done", "--help"],
        ["working", "worktree", "--change", "prune", "--help"],
        ["working", "worktree", "prune", "--companion", "/work/acme-companion", "--help"],
        ["working", "worktree", "--companion", "/work/acme-companion", "prune", "--help"],
      ]) {
        await main(["node", "mate", ...args], deps);
      }
      expect(printed.slice(5).map((page) => page.split("\n")[0])).toEqual([
        "mate workflow <command>",
        "mate workflow <command>",
        "mate workflow <command>",
        "mate workflow done <skill> [<change>] [options]",
        "mate plugin install [--local | --user] <package>[@version]",
        expect.stringMatching(/^mate artifact publish /),
        "mate workflow done <skill> [<change>] [options]",
        "mate workflow done <skill> [<change>] [options]",
        "mate working worktree <workset-id> [options]",
        "mate working worktree prune [options]",
        "mate working worktree prune [options]",
      ]);
      expect(dispatched).toEqual([]);
    } finally {
      logSpy.mockRestore();
    }
  });

  test("a second package is refused before any gate runs", async () => {
    const errors: string[] = [];
    const errorSpy = spyOn(channels, "err").mockImplementation((line) => void errors.push(line));
    try {
      const { gateCalls, deps } = recordingDeps();
      await main(["node", "mate", "plugin", "install", "@acme/a", "@acme/b"], deps);
      expect(errors.join("\n")).toStartWith("mate: Unexpected argument: @acme/b\n");
      expect(process.exitCode).toBe(1);
      expect(gateCalls).toEqual([]);
      expect(dispatched).toEqual([]);
    } finally {
      errorSpy.mockRestore();
    }
  });

  test("mate help <command> prints that command's help and starts nothing", async () => {
    const printed: string[] = [];
    const errors: string[] = [];
    const logSpy = spyOn(console, "log").mockImplementation((line) => void printed.push(line));
    const errorSpy = spyOn(channels, "err").mockImplementation((line) => void errors.push(line));
    try {
      const { gateCalls, deps } = recordingDeps({
        companion: "several companions match",
        installOk: false,
      });
      for (const command of BUILT_IN_COMMANDS) {
        await main(["node", "mate", "help", command], deps);
        expect(printed.at(-1)).toStartWith(`mate ${command}`);
      }
      await main(["node", "mate", "companion", "link", "--help"], deps);
      await main(["node", "mate", "help", "companion", "link"], deps);
      expect(printed.at(-1)).toBe(printed.at(-2)!);
      await main(["node", "mate", "help", "all"], deps);
      expect(printed.at(-1)).toContain(printed.at(-2)!);
      expect(printed.at(-1)).toContain("mate doctor [options]");
      expect(process.exitCode ?? 0).toBe(0);

      await main(["node", "mate", "help", "compnion"], deps);
      expect(errors).toEqual([
        "mate: Unknown command: compnion\nDid you mean `mate companion`?\nRun `mate help` for all commands.",
      ]);
      expect(process.exitCode).toBe(1);
      expect(gateCalls).toEqual([]);
      expect(dispatched).toEqual([]);
    } finally {
      logSpy.mockRestore();
      errorSpy.mockRestore();
    }
  });

  test("cap --help, cap -h and cap help print usage and run no gate", async () => {
    const printed: string[] = [];
    const logSpy = spyOn(console, "log").mockImplementation((...args: unknown[]) => {
      printed.push(args.join(" "));
    });
    try {
      const { gateCalls, deps } = recordingDeps({
        companion: "several companions match",
        installOk: false,
      });
      await main(["node", "mate", "cap", "--help"], deps);
      await main(["node", "mate", "cap", "-h"], deps);
      await main(["node", "mate", "cap", "help"], deps);
      expect(printed).toHaveLength(3);
      expect(printed[0]).toContain("mate cap");
      expect(printed[1]).toBe(printed[0]);
      expect(printed[2]).toBe(printed[0]);
      expect(gateCalls).toEqual([]);
      expect(dispatched).toEqual([]);
      expect(process.exitCode ?? 0).toBe(0);
    } finally {
      logSpy.mockRestore();
    }
  });

  test("studio serve --companion loads the plugins of that companion", async () => {
    spies.push(spyOn(studioCmd, "runStudioCommand").mockImplementation(async () => {}));
    const { deps } = recordingDeps();
    const companions: unknown[] = [];
    deps.hydrateDynamicPlugins = async (options) => {
      companions.push(options?.companionPath);
    };

    await main(
      ["node", "mate", "studio", "serve", "--port", "4180", "--companion", "/work/acme-companion"],
      deps,
    );
    await main(
      ["node", "mate", "studio", "serve", "--port", "4180", "--companion=/work/acme-companion"],
      deps,
    );
    await main(["node", "mate", "studio", "serve", "--port", "4180"], deps);

    expect(companions).toEqual(["/work/acme-companion", "/work/acme-companion", undefined]);
  });

  test("--help on every built-in command prints usage, except for the agents", async () => {
    const logSpy = spyOn(console, "log").mockImplementation(() => {});
    try {
      for (const command of BUILT_IN_COMMANDS) {
        const { deps } = recordingDeps({ rootKind: "companion" });
        await main(["node", "mate", command, "--help"], deps);
      }
      expect([...dispatched].sort()).toEqual(["agy", "claude", "opencode", "pi"]);
    } finally {
      logSpy.mockRestore();
    }
  });
});

test("--version still refreshes the runtime links", async () => {
  const logSpy = spyOn(console, "log").mockImplementation(() => {});
  let refreshed = 0;
  try {
    await main(["node", "mate", "--version"], {
      ensureUnambiguousCompanion: async () => undefined,
      inspectInstallPreflight: async () => ({ ok: true }),
      hydrateDynamicPlugins: async () => {},
      resolveRootContext: async () => {
        throw new Error("not reached");
      },
      refreshRuntimeDirectory: async () => {
        refreshed += 1;
        return { changed: [] };
      },
    });
    expect(refreshed).toBe(1);
  } finally {
    logSpy.mockRestore();
  }
});

describe("plugin CLI commands", () => {
  const okDeps: MainDeps = {
    ensureUnambiguousCompanion: async () => undefined,
    inspectInstallPreflight: async () => ({ ok: true }),
    hydrateDynamicPlugins: async () => {},
    resolveRootContext: async () => ({
      kind: "core",
      origin: "none",
      linkedRepository: null,
      resolution: { match: null, ambiguousMatches: [], failures: [] },
    }),
  };

  function makePlugin(id: string, cliCommands?: PluginCliCommand[], cliNamespace?: string): Plugin {
    return {
      id,
      kind: "capability",
      label: id,
      description: "",
      defaultSelected: false,
      isEnabled: () => true,
      async apply() {},
      async teardown() {},
      cliCommands,
      cliNamespace,
    };
  }

  function activate(...plugins: Plugin[]): void {
    setActiveDistribution({
      config: { runtime: "bun", version: "1.0.0" },
      registry: new PluginRegistry(plugins),
    });
  }

  afterEach(() => {
    resetActiveDistribution();
  });

  test("dispatches a service's own command without gating it on a companion", async () => {
    const received: string[][] = [];
    const plugin = makePlugin("acme");
    plugin.service = {
      apiVersion: 1,
      id: "acme",
      label: "Acme",
      command: {
        name: "acme",
        usage: ["acme serve"],
        run: async (argv) => void received.push(argv),
      },
    };
    activate(plugin);
    let companionChecks = 0;
    await main(["node", "mate", "acme", "serve", "--socket", "/run/acme.sock"], {
      ...okDeps,
      ensureUnambiguousCompanion: async () => {
        companionChecks++;
        return "several companions match";
      },
    });
    expect(received).toEqual([["serve", "--socket", "/run/acme.sock"]]);
    expect(companionChecks).toBe(0);
  });

  test("a built-in command wins over a service command of the same name", async () => {
    const received: string[][] = [];
    const plugin = makePlugin("acme");
    plugin.service = {
      apiVersion: 1,
      id: "acme",
      label: "Acme",
      command: { name: "doctor", usage: [], run: async (argv) => void received.push(argv) },
    };
    activate(plugin);
    const logSpy = spyOn(console, "log").mockImplementation(() => {});
    try {
      await main(["node", "mate", "doctor"], okDeps).catch(() => {});
    } finally {
      logSpy.mockRestore();
    }
    expect(received).toEqual([]);
  });

  test("dispatches `<distribution> cap <pluginId> <name>` to the plugin's run with remaining argv", async () => {
    const received: string[][] = [];
    activate(
      makePlugin("acme", [
        {
          name: "mcp",
          description: "Start the acme MCP server.",
          run: async (argv) => {
            received.push(argv);
          },
        },
      ]),
    );

    await main(["node", "mate", "cap", "acme", "mcp", "--flag"], okDeps);

    expect(received).toEqual([["--flag"]]);
  });

  test("reports a repair on stderr without taking over plugin stdout", async () => {
    const logs: string[] = [];
    const logSpy = spyOn(console, "log").mockImplementation((...args: unknown[]) => {
      logs.push(args.join(" "));
    });
    const stderrSpy = spyOn(process.stderr, "write").mockImplementation(() => true);
    let inspections = 0;
    activate(
      makePlugin("acme", [
        {
          name: "mcp",
          description: "Start the acme MCP server.",
          run: async () => console.log("plugin output"),
        },
      ]),
    );
    const deps: MainDeps = {
      ...okDeps,
      inspectInstallPreflight: async () => {
        inspections++;
        return inspections === 1
          ? {
              ok: false,
              reason: "stale state",
              plan: {
                context: { kind: "core" as const, config: {} as never, fingerprint: "context" },
                requirements: [],
                deferred: [],
                fingerprint: "requirements",
              },
            }
          : { ok: true };
      },
      repairInstallState: async () => {},
    };

    try {
      await main(["node", "mate", "cap", "acme", "mcp"], deps);
      expect(logs).toEqual(["plugin output"]);
      expect(stderrSpy).toHaveBeenCalledWith("mate: repaired installation state; continuing.\n");
    } finally {
      logSpy.mockRestore();
      stderrSpy.mockRestore();
    }
  });

  test("cliNamespace overrides the plugin id as the cap namespace", async () => {
    const received: string[][] = [];
    const stderrSpy = spyOn(process.stderr, "write").mockImplementation(() => true);
    activate(
      makePlugin(
        "acme-discovery",
        [
          {
            name: "mcp",
            description: "Start the MCP server.",
            run: async (argv) => {
              received.push(argv);
            },
          },
        ],
        "acme",
      ),
    );

    try {
      await main(["node", "mate", "cap", "acme", "mcp"], okDeps);
      expect(received).toEqual([[]]);

      await main(["node", "mate", "cap", "acme-discovery", "mcp"], okDeps);
      expect(received).toEqual([[]]);
      expect(process.exitCode).toBe(1);
    } finally {
      stderrSpy.mockRestore();
    }
  });

  test("cap friction names no command", async () => {
    const writes: string[] = [];
    const stderrSpy = spyOn(process.stderr, "write").mockImplementation((chunk: unknown) => {
      writes.push(String(chunk));
      return true;
    });
    activate(makePlugin("acme"));

    try {
      await main(["node", "mate", "cap", "friction", "list"], okDeps);
      expect(writes.join("")).toContain("unknown capability command: friction");
      expect(process.exitCode).toBe(1);
    } finally {
      stderrSpy.mockRestore();
    }
  });

  test("a plugin without cliCommands does not claim a cap namespace", async () => {
    const writes: string[] = [];
    const stderrSpy = spyOn(process.stderr, "write").mockImplementation((chunk: unknown) => {
      writes.push(String(chunk));
      return true;
    });
    activate(makePlugin("acme"));

    try {
      await main(["node", "mate", "cap", "acme", "mcp"], okDeps);
      expect(writes.join("")).toContain("unknown capability command: acme");
      expect(process.exitCode).toBe(1);
    } finally {
      stderrSpy.mockRestore();
    }
  });

  test("an unknown subcommand under a plugin namespace fails and lists the available commands", async () => {
    const errors: string[] = [];
    const errorSpy = spyOn(channels, "err").mockImplementation((...args: unknown[]) => {
      errors.push(args.join(" "));
    });
    activate(
      makePlugin("acme", [
        { name: "mcp", description: "Start the acme MCP server.", run: async () => {} },
      ]),
    );

    try {
      await main(["node", "mate", "cap", "acme", "nope"], okDeps);
      expect(errors[0]).toStartWith("mate: Unknown command: cap acme nope\n");
      expect(errors[0]).toContain("mate cap acme mcp");
      expect(process.exitCode).toBe(1);
    } finally {
      errorSpy.mockRestore();
    }
  });

  test("cap <namespace> --help reaches the plugin namespace", async () => {
    const logs: string[] = [];
    const logSpy = spyOn(console, "log").mockImplementation((...args: unknown[]) => {
      logs.push(args.join(" "));
    });
    const stdoutSpy = spyOn(process.stdout, "write").mockImplementation((chunk: unknown) => {
      logs.push(String(chunk));
      return true;
    });
    activate(
      makePlugin("acme", [
        { name: "mcp", description: "Start the acme MCP server.", run: async () => {} },
      ]),
    );

    try {
      await main(["node", "mate", "cap", "acme", "--help"], okDeps);
      expect(logs.join("\n")).toContain("mate cap acme mcp");
    } finally {
      logSpy.mockRestore();
      stdoutSpy.mockRestore();
    }
  });

  test("plugin commands are not mounted at the top level and cannot shadow framework commands", async () => {
    const received: string[][] = [];
    const logs: string[] = [];
    const errorSpy = spyOn(channels, "err").mockImplementation(() => {});
    const logSpy = spyOn(console, "log").mockImplementation((...args: unknown[]) => {
      logs.push(args.join(" "));
    });
    activate(
      makePlugin("acme", [
        {
          name: "help",
          description: "Plugin-owned help.",
          run: async (argv) => {
            received.push(argv);
          },
        },
      ]),
    );

    try {
      await main(["node", "mate", "help"], okDeps);
      expect(received).toEqual([]);
      expect(logs.length).toBeGreaterThan(0);

      await main(["node", "mate", "acme", "help"], okDeps);
      expect(received).toEqual([]);
      expect(process.exitCode).toBe(1);

      await main(["node", "mate", "cap", "acme", "help"], okDeps);
      expect(received).toEqual([[]]);
    } finally {
      logSpy.mockRestore();
      errorSpy.mockRestore();
    }
  });
});
