import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { afterEach, beforeEach, describe, expect, mock, test } from "bun:test";

import { createMate } from "../../create-mate";
import { resetActiveDistribution } from "../../distribution";
import { runInstallPlan } from "../../lib/install";
import { MemberChoicesStore } from "../../lib/member-choices";
import type { CapabilityPlugin } from "../../tools/setup/plugin";
import type { ShellEnvironment } from "../../lib/shell-completion-install";
import { createPlainReporter } from "../install-steps";
import { parseMemberChoiceFlags, runInstallCommand } from "./install";

/** A capability whose tool the companion recommends, installed into memory. */
function recommendedTool() {
  const state = { installed: false, installs: 0 };
  const plugin: CapabilityPlugin = {
    id: "acme-tool",
    kind: "capability",
    label: "Acme Tool",
    description: "A recommended tool.",
    defaultSelected: false,
    isEnabled: (config) => (config.capabilities ?? []).some((c) => c.name === "acme-tool"),
    getInstallRequirements: () => [
      {
        id: "capability:acme-tool",
        label: "Acme Tool CLI",
        group: "companion",
        source: "Acme capability",
        command: "install acme-tool",
        recommendedBy: ["acme-tool"],
        detect: () => state.installed,
        install: async () => {
          state.installs += 1;
          state.installed = true;
        },
      },
    ],
    async apply() {},
    async teardown() {},
  };
  return { plugin, state };
}

describe("mate install and the companion's recommended tools", () => {
  const originalHome = process.env.HOME;
  const originalPath = process.env.PATH;
  const originalArtifactPath = process.env.MATE_ARTIFACT_PATH;
  let home: string;
  let companion: string;
  let store: MemberChoicesStore;
  let output: string[];
  let originalLog: typeof console.log;

  beforeEach(async () => {
    home = await fs.mkdtemp(path.join(os.tmpdir(), "mate-install-choices-"));
    process.env.HOME = home;
    // Bun itself satisfies the core requirement, so nothing real is installed.
    process.env.PATH = path.dirname(process.execPath);
    companion = path.join(home, "companion");
    await fs.mkdir(path.join(companion, ".mate", "config"), { recursive: true });
    await fs.writeFile(
      path.join(companion, ".mate", "config", "framework.yaml"),
      "type: companion\nallowedAgents: []\ncapabilities:\n  - name: acme-tool\n",
    );
    process.env.MATE_ARTIFACT_PATH = companion;
    store = new MemberChoicesStore(path.join(home, ".mate", "member-choices.yaml"));
    output = [];
    originalLog = console.log;
    console.log = (...args: unknown[]) => {
      output.push(args.join(" "));
    };
  });

  afterEach(async () => {
    console.log = originalLog;
    resetActiveDistribution();
    await fs.rm(home, { recursive: true, force: true });
    if (originalHome === undefined) delete process.env.HOME;
    else process.env.HOME = originalHome;
    if (originalPath === undefined) delete process.env.PATH;
    else process.env.PATH = originalPath;
    if (originalArtifactPath === undefined) delete process.env.MATE_ARTIFACT_PATH;
    else process.env.MATE_ARTIFACT_PATH = originalArtifactPath;
  });

  function useDistribution(plugin: CapabilityPlugin): void {
    createMate({ config: { runtime: "bun", version: "1.0.0" }, plugins: [plugin] });
  }

  test("--yes alone does not install a recommended tool and says how to get it", async () => {
    const { plugin, state } = recommendedTool();
    useDistribution(plugin);

    expect(await runInstallCommand(["--yes"], companion, { memberChoicesStore: store })).toBe(true);

    expect(state.installs).toBe(0);
    expect(output.join("\n")).toContain("Acme Tool: not chosen yet");
    expect(output.join("\n")).toContain("mate install --with acme-tool");
    expect(await store.read(companion)).toEqual({});
  });

  test("--with installs a recommended tool and remembers the choice", async () => {
    const { plugin, state } = recommendedTool();
    useDistribution(plugin);

    await runInstallCommand(["--yes", "--with", "acme-tool"], companion, {
      memberChoicesStore: store,
    });

    expect(state.installs).toBe(1);
    expect(await store.read(companion)).toEqual({ "acme-tool": "accepted" });
  });

  test("a terminal asks once; a declined tool is neither installed nor asked about again", async () => {
    const { plugin, state } = recommendedTool();
    useDistribution(plugin);
    const confirm = mock(async (_question: string) => false);
    const deps = {
      memberChoicesStore: store,
      confirm,
      isTTY: true,
      renderExecution: (plan: Parameters<typeof runInstallPlan>[0]) => runInstallPlan(plan),
      shellEnvironment: { home, platform: "linux" as const },
    };

    expect(await runInstallCommand([], companion, deps)).toBe(true);
    expect(await runInstallCommand([], companion, deps)).toBe(true);

    expect(confirm).toHaveBeenCalledTimes(1);
    expect(confirm.mock.calls[0]).toEqual([
      "This companion recommends Acme Tool. Install it for you? [y/N] ",
    ]);
    expect(state.installs).toBe(0);
    expect(await store.read(companion)).toEqual({ "acme-tool": "declined" });
    expect(output.join("\n")).toContain("Acme Tool: declined");
  });

  test("accepting in a terminal installs without a second confirmation", async () => {
    const { plugin, state } = recommendedTool();
    useDistribution(plugin);
    const confirm = mock(async () => true);

    await runInstallCommand([], companion, {
      memberChoicesStore: store,
      confirm,
      isTTY: true,
      renderExecution: (plan) => runInstallPlan(plan),
      shellEnvironment: { home, platform: "linux" },
    });

    expect(confirm).toHaveBeenCalledTimes(1);
    expect(state.installs).toBe(1);
    expect(await store.read(companion)).toEqual({ "acme-tool": "accepted" });
  });

  test("--without records a decline that a later --with overrides", async () => {
    const { plugin, state } = recommendedTool();
    useDistribution(plugin);

    await runInstallCommand(["--yes", "--without=acme-tool"], companion, {
      memberChoicesStore: store,
    });
    expect(await store.read(companion)).toEqual({ "acme-tool": "declined" });
    expect(state.installs).toBe(0);

    await runInstallCommand(["--yes", "--with", "acme-tool"], companion, {
      memberChoicesStore: store,
    });
    expect(await store.read(companion)).toEqual({ "acme-tool": "accepted" });
    expect(state.installs).toBe(1);
  });
  describe("tab completion", () => {
    const QUESTION = "Enable tab completion for `mate` commands in your shell?";
    const zshrc = () => path.join(home, ".zshrc");
    const zshScript = () => path.join(home, ".mate", "completion", "mate.zsh");
    const exists = (file: string) =>
      fs.access(file).then(
        () => true,
        () => false,
      );

    async function install(
      argv: string[],
      options: {
        tty?: boolean;
        shell?: string;
        answer?: boolean;
        at?: string;
        environment?: Partial<ShellEnvironment>;
      } = {},
    ) {
      const confirm = mock(async (_question: string, _options?: { defaultYes?: boolean }) =>
        Boolean(options.answer),
      );
      const ok = await runInstallCommand(argv, options.at ?? companion, {
        memberChoicesStore: store,
        confirm,
        isTTY: options.tty ?? true,
        renderExecution: (plan) => runInstallPlan(plan),
        shellEnvironment: {
          home,
          shell: options.shell ?? "/bin/zsh",
          platform: "linux",
          ...options.environment,
        },
        reporter: createPlainReporter(),
      });
      return { ok, asked: confirm.mock.calls.filter(([question]) => question === QUESTION) };
    }

    beforeEach(async () => {
      useDistribution(recommendedTool().plugin);
      await store.record(companion, { "acme-tool": "declined" });
    });

    test("the first terminal install asks with Yes preselected and records it for the machine", async () => {
      const { ok, asked } = await install([], { answer: true });

      expect(ok).toBe(true);
      expect(asked).toEqual([[QUESTION, { defaultYes: true }]]);
      expect(await store.readMachine()).toEqual({ completion: "accepted" });
      expect(await fs.readFile(zshrc(), "utf8")).toContain("# >>> mate completion >>>");
      expect(await exists(zshScript())).toBe(true);
      expect(output.join("\n")).toContain("loaded from ~/.zshrc");
    });

    test("another companion does not ask again", async () => {
      await install([], { answer: false });
      const other = path.join(home, "other-companion");
      await fs.mkdir(path.join(other, ".mate", "config"), { recursive: true });
      await fs.writeFile(
        path.join(other, ".mate", "config", "framework.yaml"),
        "type: companion\nallowedAgents: []\n",
      );
      process.env.MATE_ARTIFACT_PATH = other;

      const { asked } = await install([], { answer: true, at: other });

      expect(asked).toEqual([]);
      expect(await store.readMachine()).toEqual({ completion: "declined" });
    });

    test("a non-interactive --yes install asks nothing, records nothing and edits no file", async () => {
      const { asked } = await install(["--yes"], { tty: false, answer: true });

      expect(asked).toEqual([]);
      expect(await store.readMachine()).toEqual({});
      expect(await exists(zshrc())).toBe(false);
      expect(await exists(zshScript())).toBe(false);
    });

    test("an unsupported login shell is not asked", async () => {
      const { asked } = await install([], { shell: "/usr/bin/fish", answer: true });

      expect(asked).toEqual([]);
      expect(await store.readMachine()).toEqual({});
    });

    test("--with completion accepts without asking; --without completion removes it", async () => {
      await fs.writeFile(zshrc(), "export ACME=1\n");

      const accepted = await install(["--with", "completion"], { answer: false });
      expect(accepted.asked).toEqual([]);
      expect(await store.readMachine()).toEqual({ completion: "accepted" });
      expect(await store.read(companion)).toEqual({ "acme-tool": "declined" });
      expect(await fs.readFile(zshrc(), "utf8")).toContain("# >>> mate completion >>>");

      const removed = await install(["--without", "completion"], { answer: true });
      expect(removed.asked).toEqual([]);
      expect(await store.readMachine()).toEqual({ completion: "declined" });
      expect(await fs.readFile(zshrc(), "utf8")).toBe("export ACME=1\n");
      expect(await exists(zshScript())).toBe(false);
    });

    async function windows(policy: string) {
      const bin = path.join(home, "bin");
      await fs.mkdir(bin, { recursive: true });
      await fs.writeFile(path.join(bin, "pwsh.exe"), "");
      await fs.chmod(path.join(bin, "pwsh.exe"), 0o755);
      const profile = path.join(
        home,
        "Documents",
        "PowerShell",
        "Microsoft.PowerShell_profile.ps1",
      );
      const environment: Partial<ShellEnvironment> = {
        shell: undefined,
        platform: "win32",
        path: bin,
        probe: async () => ({ profile, policy }),
      };
      return { environment, profile };
    }

    test("Windows with PowerShell asks and writes the profile block", async () => {
      const { environment, profile } = await windows("RemoteSigned");

      const { ok, asked } = await install([], { answer: true, environment });

      expect(ok).toBe(true);
      expect(asked).toEqual([[QUESTION, { defaultYes: true }]]);
      expect(await fs.readFile(profile, "utf8")).toContain("mate.ps1");
      expect(output.join("\n")).toContain("pwsh, loaded from ~");
    });

    test("a restricted execution policy warns and is not changed", async () => {
      const { environment, profile } = await windows("Restricted");

      expect((await install(["--with", "completion"], { environment })).ok).toBe(true);

      expect(await fs.readFile(profile, "utf8")).toContain("mate.ps1");
      expect(output.join("\n")).toContain(
        "pwsh: execution policy Restricted keeps the profile from loading it; run `Set-ExecutionPolicy -Scope CurrentUser RemoteSigned`",
      );
    });

    test("a startup file that cannot be written warns and does not fail the install", async () => {
      await fs.mkdir(zshrc());

      const { ok } = await install(["--with", "completion"]);

      expect(ok).toBe(true);
      expect(process.exitCode || 0).toBe(0);
      expect(output.join("\n")).toContain("zsh: ~/.zshrc not written");
    });

    test("declining in the prompt writes nothing", async () => {
      const { asked } = await install([], { answer: false });

      expect(asked).toHaveLength(1);
      expect(await store.readMachine()).toEqual({ completion: "declined" });
      expect(await exists(zshrc())).toBe(false);
      expect(await exists(zshScript())).toBe(false);
    });

    test("an accepted answer refreshes the script without a terminal but leaves the startup file", async () => {
      await store.recordMachine({ completion: "accepted" });

      await install(["--yes"], { tty: false });

      expect(await exists(zshScript())).toBe(true);
      expect(await exists(zshrc())).toBe(false);
      expect(output.join("\n")).toContain("shell completion: zsh, scripts updated");
    });
  });
});

describe("parseMemberChoiceFlags", () => {
  test("reads repeated and comma-separated --with/--without", () => {
    expect(
      parseMemberChoiceFlags([
        "--yes",
        "--with",
        "rtk",
        "--with=tokensave,graphify",
        "--without",
        "context-mode",
      ]),
    ).toEqual({
      rtk: "accepted",
      tokensave: "accepted",
      graphify: "accepted",
      "context-mode": "declined",
    });
  });

  test("refuses a flag without a capability id", () => {
    expect(parseMemberChoiceFlags(["--with"])).toEqual({
      error: "--with requires a capability id",
    });
    expect(parseMemberChoiceFlags(["--without", "--yes"])).toEqual({
      error: "--without requires a capability id",
    });
  });
});
