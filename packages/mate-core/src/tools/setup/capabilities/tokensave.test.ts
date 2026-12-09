import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { afterEach, beforeEach, describe, expect, mock, spyOn, test, type Mock } from "bun:test";

import {
  DEFAULT_SECRET_DENY_PATTERNS,
  defaultSecretPolicy,
  parseSecretsConfig,
} from "../../../runtime/secret-patterns";
import type { SetupContext } from "../plugin";
import { reconcileOpenCodeContributions } from "../providers/opencode";
import {
  TOKENSAVE_SUPPORTED_AGENTS,
  TOKENSAVE_MIN_RUST_VERSION,
  TOKENSAVE_STORE_CONFIG_FILE,
  TOKENSAVE_STORE_DIR,
  TOKENSAVE_WORKING_REPO_EXCLUDE_ENTRIES,
  ensureTokensaveBranchingPosture,
  ensureTokensaveStoreExcluded,
  isTokensaveAgentIntegrated,
  isTokensaveIndexed,
  tokensaveDeps,
  createTokensavePlugin,
} from "./tokensave";

const tokensavePlugin = createTokensavePlugin();

const tempRoots: string[] = [];

afterEach(async () => {
  await Promise.all(tempRoots.splice(0).map((dir) => fs.rm(dir, { recursive: true, force: true })));
});

function makeCtx(
  companionPath: string,
  opts?: { repoPath?: string; providers?: string[]; mode?: "setup" | "sync" },
): SetupContext {
  return {
    companionPath,
    activeProviders: opts?.providers ?? [],
    mode: opts?.mode ?? "setup",
    repoPath: opts?.repoPath,
    config: {
      allowedAgents: opts?.providers ?? [],
      capabilities: [{ name: "tokensave" }],
    },
  };
}

describe("TOKENSAVE_WORKING_REPO_EXCLUDE_ENTRIES", () => {
  test("contains TokenSave local git exclude entries", () => {
    expect(TOKENSAVE_WORKING_REPO_EXCLUDE_ENTRIES).toContain(".tokensave/");
  });
});

describe("ensureTokensaveStoreExcluded", () => {
  test("adds its line and leaves the user's lines as they were", async () => {
    const repo = await fs.mkdtemp(path.join(os.tmpdir(), "acme-tokensave-exclude-"));
    tempRoots.push(repo);
    await fs.mkdir(path.join(repo, ".git", "info"), { recursive: true });
    const user = "# acme\n  *.indented\n\n*.log\n";
    await fs.writeFile(path.join(repo, ".git", "info", "exclude"), user, "utf8");

    await ensureTokensaveStoreExcluded(repo);

    expect(await fs.readFile(path.join(repo, ".git", "info", "exclude"), "utf8")).toBe(
      `${user}.tokensave/\n`,
    );
  });
});

describe("TOKENSAVE_SUPPORTED_AGENTS", () => {
  test("includes claude and opencode", () => {
    expect(TOKENSAVE_SUPPORTED_AGENTS.has("claude")).toBe(true);
    expect(TOKENSAVE_SUPPORTED_AGENTS.has("opencode")).toBe(true);
  });
});

describe("tokensavePlugin.apply", () => {
  let runMock: Mock<typeof tokensaveDeps.run>;
  let runCommandMock: Mock<typeof tokensaveDeps.runCommand>;
  let runShellCommandMock: Mock<typeof tokensaveDeps.runShellCommand>;
  let rustcVersionMock: Mock<typeof tokensaveDeps.rustcVersion>;
  let originalDeps: typeof tokensaveDeps;

  beforeEach(() => {
    originalDeps = { ...tokensaveDeps };
    runMock = mock<typeof tokensaveDeps.run>(() => ({ ok: true, stderr: "", stdout: "" }));
    runCommandMock = mock<typeof tokensaveDeps.runCommand>(async () => {});
    runShellCommandMock = mock<typeof tokensaveDeps.runShellCommand>(async () => {});
    rustcVersionMock = mock<typeof tokensaveDeps.rustcVersion>(() => ({
      ok: true,
      stderr: "",
      stdout: "rustc 1.95.0",
    }));
    tokensaveDeps.run = runMock;
    tokensaveDeps.runCommand = runCommandMock;
    tokensaveDeps.runShellCommand = runShellCommandMock;
    tokensaveDeps.rustcVersion = rustcVersionMock;
    tokensaveDeps.isCommandOnPath = () => false;
    tokensaveDeps.platform = () => "darwin";
    tokensaveDeps.pathValue = () => "";
  });

  afterEach(() => {
    tokensaveDeps.run = originalDeps.run;
    tokensaveDeps.isCommandOnPath = originalDeps.isCommandOnPath;
    tokensaveDeps.runCommand = originalDeps.runCommand;
    tokensaveDeps.runShellCommand = originalDeps.runShellCommand;
    tokensaveDeps.rustcVersion = originalDeps.rustcVersion;
    tokensaveDeps.platform = originalDeps.platform;
    tokensaveDeps.pathValue = originalDeps.pathValue;
    tokensaveDeps.readMemberChoices = originalDeps.readMemberChoices;
  });

  test("no-ops when repoPath is undefined", async () => {
    const companionDir = await fs.mkdtemp(path.join(os.tmpdir(), "mate-ts-"));
    tempRoots.push(companionDir);
    const ctx = makeCtx(companionDir);
    await tokensavePlugin.apply(ctx);
    expect(runMock).not.toHaveBeenCalled();
  });

  test("checks the binary without building the graph or installing when tokensave is already present", async () => {
    const companionDir = await fs.mkdtemp(path.join(os.tmpdir(), "mate-ts-"));
    const repoDir = await fs.mkdtemp(path.join(os.tmpdir(), "mate-repo-"));
    tempRoots.push(companionDir, repoDir);

    const ctx = makeCtx(companionDir, { repoPath: repoDir, providers: ["claude", "opencode"] });
    await tokensavePlugin.apply(ctx);

    const calls = runMock.mock.calls;
    expect(runCommandMock).not.toHaveBeenCalled();
    expect(runShellCommandMock).not.toHaveBeenCalled();

    // The graph build (init/sync) is the job of `mate cap index`, never plugin apply.
    expect(calls.map((c) => c[0][0])).toEqual(["--version", "install", "install"]);
    expect(calls[0][1]).toBe(repoDir);
  });

  test.each([
    ["7.15.0", false],
    ["7.14.0", true],
    ["7.16.0", true],
  ])(
    "setup and the install plan never upgrade tokensave %s, warning: %p",
    async (installed, warns) => {
      const companionDir = await fs.mkdtemp(path.join(os.tmpdir(), "mate-ts-"));
      const repoDir = await fs.mkdtemp(path.join(os.tmpdir(), "mate-repo-"));
      tempRoots.push(companionDir, repoDir);
      runMock = mock<typeof tokensaveDeps.run>(() => ({
        ok: true,
        stderr: "",
        stdout: `tokensave ${installed}\n`,
      }));
      tokensaveDeps.run = runMock;

      const stderrWrites: string[] = [];
      const originalStderrWrite = process.stderr.write.bind(process.stderr);
      process.stderr.write = ((chunk: string | Uint8Array) => {
        stderrWrites.push(String(chunk));
        return true;
      }) as typeof process.stderr.write;
      try {
        await tokensavePlugin.apply(
          makeCtx(companionDir, { repoPath: repoDir, providers: ["claude"] }),
        );
        await tokensavePlugin
          .getInstallRequirements?.({ config: makeCtx(companionDir).config })[0]
          ?.update?.();
      } finally {
        process.stderr.write = originalStderrWrite;
      }

      expect(runMock.mock.calls.map((call) => call[0][0])).not.toContain("upgrade");
      const warnings = stderrWrites.filter((line) => line.includes("pins 7.15.0"));
      expect(warnings).toHaveLength(warns ? 2 : 0);
      for (const warning of warnings) {
        expect(warning).toContain(`tokensave ${installed} is installed`);
        expect(warning).toContain("cargo install --locked tokensave --version 7.15.0");
      }
    },
  );

  test("runs the native agent installer per active provider in sorted order during setup", async () => {
    const companionDir = await fs.mkdtemp(path.join(os.tmpdir(), "mate-ts-"));
    const repoDir = await fs.mkdtemp(path.join(os.tmpdir(), "mate-repo-"));
    tempRoots.push(companionDir, repoDir);

    const ctx = makeCtx(companionDir, { repoPath: repoDir, providers: ["opencode", "claude"] });
    await tokensavePlugin.apply(ctx);

    const installCalls = runMock.mock.calls.filter((c) => c[0][0] === "install");
    expect(installCalls.map((c) => c[0])).toEqual([
      ["install", "--agent", "claude", "--git-hook", "no", "--wildcard-permissions"],
      ["install", "--agent", "opencode", "--git-hook", "no", "--wildcard-permissions"],
    ]);
    for (const call of installCalls) {
      expect(call[1]).toBe(repoDir);
    }
  });

  test("skips the native agent installer for unsupported providers", async () => {
    const companionDir = await fs.mkdtemp(path.join(os.tmpdir(), "mate-ts-"));
    const repoDir = await fs.mkdtemp(path.join(os.tmpdir(), "mate-repo-"));
    tempRoots.push(companionDir, repoDir);

    const ctx = makeCtx(companionDir, {
      repoPath: repoDir,
      providers: ["claude", "unknown-agent"],
    });
    await tokensavePlugin.apply(ctx);

    const installCalls = runMock.mock.calls.filter((c) => c[0][0] === "install");
    expect(installCalls.map((c) => c[0])).toEqual([
      ["install", "--agent", "claude", "--git-hook", "no", "--wildcard-permissions"],
    ]);
  });

  test("reports a failed native agent install on stderr without failing setup", async () => {
    const companionDir = await fs.mkdtemp(path.join(os.tmpdir(), "mate-ts-"));
    const repoDir = await fs.mkdtemp(path.join(os.tmpdir(), "mate-repo-"));
    tempRoots.push(companionDir, repoDir);

    runMock = mock<typeof tokensaveDeps.run>((args: string[]) => {
      if (args[0] === "install") {
        return { ok: false, stderr: "boom", stdout: "" };
      }
      return { ok: true, stderr: "", stdout: "" };
    });
    tokensaveDeps.run = runMock;

    const stderrWrites: string[] = [];
    const originalStderrWrite = process.stderr.write.bind(process.stderr);
    process.stderr.write = ((chunk: string | Uint8Array) => {
      stderrWrites.push(String(chunk));
      return true;
    }) as typeof process.stderr.write;

    try {
      const ctx = makeCtx(companionDir, { repoPath: repoDir, providers: ["claude", "opencode"] });
      await tokensavePlugin.apply(ctx);
    } finally {
      process.stderr.write = originalStderrWrite;
    }

    // Both providers are still attempted despite the first failure.
    const installCalls = runMock.mock.calls.filter((c) => c[0][0] === "install");
    expect(installCalls.length).toBe(2);
    expect(stderrWrites.join("")).toContain("claude");
    expect(stderrWrites.join("")).toContain("opencode");
    expect(stderrWrites.join("")).toContain("boom");
  });

  test("never creates or modifies the global tokensave config itself", async () => {
    const homeDir = await fs.mkdtemp(path.join(os.tmpdir(), "mate-home-"));
    const repoDir = await fs.mkdtemp(path.join(os.tmpdir(), "mate-repo-"));
    tempRoots.push(homeDir, repoDir);

    const configFile = path.join(homeDir, ".tokensave", "config.toml");
    const originalHome = process.env.HOME;
    process.env.HOME = homeDir;

    /** A per-project store exists, so apply's posture reconciliation actually writes. */
    await fs.mkdir(path.join(repoDir, TOKENSAVE_STORE_DIR), { recursive: true });
    await fs.writeFile(
      path.join(repoDir, TOKENSAVE_STORE_DIR, TOKENSAVE_STORE_CONFIG_FILE),
      JSON.stringify({ exclude: ["dist"] }, null, 2) + "\n",
      "utf8",
    );

    try {
      // Absent config stays absent.
      await tokensavePlugin.apply(
        makeCtx(homeDir, { repoPath: repoDir, providers: ["claude", "opencode"] }),
      );
      await expect(fs.access(configFile)).rejects.toThrow();

      const repoConfig = JSON.parse(
        await fs.readFile(
          path.join(repoDir, TOKENSAVE_STORE_DIR, TOKENSAVE_STORE_CONFIG_FILE),
          "utf8",
        ),
      );
      expect(repoConfig).toEqual({
        exclude: ["dist", ...DEFAULT_SECRET_DENY_PATTERNS.map((pattern) => `**/${pattern}`)],
        auto_track: false,
        suppress_scope_warning: true,
      });

      // Pre-existing config stays byte-identical.
      const original = `upload_enabled = true\ninstalled_agents = ["claude"]\n`;
      await fs.mkdir(path.dirname(configFile), { recursive: true });
      await fs.writeFile(configFile, original, "utf8");
      await tokensavePlugin.apply(
        makeCtx(homeDir, { repoPath: repoDir, providers: ["claude", "opencode"] }),
      );
      expect(await fs.readFile(configFile, "utf8")).toBe(original);
    } finally {
      process.env.HOME = originalHome;
    }
  });

  test("skips unsupported agents", async () => {
    const companionDir = await fs.mkdtemp(path.join(os.tmpdir(), "mate-ts-"));
    const repoDir = await fs.mkdtemp(path.join(os.tmpdir(), "mate-repo-"));
    tempRoots.push(companionDir, repoDir);

    const ctx = makeCtx(companionDir, { repoPath: repoDir, providers: ["unknown-agent"] });
    await tokensavePlugin.apply(ctx);

    expect(runMock).not.toHaveBeenCalled();
    expect(runCommandMock).not.toHaveBeenCalled();
  });

  test("installs tokensave with brew when the binary is missing, without building the graph", async () => {
    const companionDir = await fs.mkdtemp(path.join(os.tmpdir(), "mate-ts-"));
    const repoDir = await fs.mkdtemp(path.join(os.tmpdir(), "mate-repo-"));
    tempRoots.push(companionDir, repoDir);

    let versionChecks = 0;
    runMock = mock<typeof tokensaveDeps.run>((args: string[]) => {
      if (args[0] === "--version") {
        versionChecks += 1;
        return { ok: versionChecks > 1, stderr: "", stdout: "" };
      }
      return { ok: true, stderr: "", stdout: "" };
    });
    tokensaveDeps.run = runMock;
    tokensaveDeps.isCommandOnPath = (command) => command === "brew";
    tokensaveDeps.pathValue = () => "/opt/homebrew/bin";

    const ctx = makeCtx(companionDir, { repoPath: repoDir, providers: ["claude"] });
    await tokensavePlugin.apply(ctx);

    expect(runCommandMock).toHaveBeenCalledWith("brew", [
      "install",
      "aovestdipaperino/tap/tokensave",
    ]);
    // Probes the binary, re-probes it after the install; no init/sync — that is `mate cap index`.
    expect(runMock.mock.calls.map((call) => call[0][0])).toEqual([
      "--version",
      "--version",
      "install",
    ]);
  });

  test("installs tokensave with cargo using its lockfile", async () => {
    const companionDir = await fs.mkdtemp(path.join(os.tmpdir(), "mate-ts-"));
    const repoDir = await fs.mkdtemp(path.join(os.tmpdir(), "mate-repo-"));
    tempRoots.push(companionDir, repoDir);

    let versionChecks = 0;
    runMock = mock<typeof tokensaveDeps.run>((args: string[]) => {
      if (args[0] === "--version") {
        versionChecks += 1;
        return { ok: versionChecks > 1, stderr: "", stdout: "" };
      }
      return { ok: true, stderr: "", stdout: "" };
    });
    tokensaveDeps.run = runMock;
    tokensaveDeps.isCommandOnPath = (command) => command === "cargo";
    tokensaveDeps.pathValue = () => "/usr/bin";

    await tokensavePlugin.apply(
      makeCtx(companionDir, { repoPath: repoDir, providers: ["claude"] }),
    );

    expect(runCommandMock).toHaveBeenCalledWith("cargo", [
      "install",
      "--locked",
      "tokensave",
      "--version",
      "7.15.0",
    ]);
    expect(
      tokensavePlugin.getInstallRequirements?.({
        companionPath: companionDir,
        config: makeCtx(companionDir).config,
      })[0]?.command,
    ).toBe("cargo install --locked tokensave --version 7.15.0");
  });

  test("plans the pinned cargo install over brew without probing rustc", async () => {
    const companionDir = await fs.mkdtemp(path.join(os.tmpdir(), "mate-ts-"));
    const repoDir = await fs.mkdtemp(path.join(os.tmpdir(), "mate-repo-"));
    tempRoots.push(companionDir, repoDir);

    tokensaveDeps.isCommandOnPath = (command) => command === "brew" || command === "cargo";
    tokensaveDeps.pathValue = () => "/opt/homebrew/bin:/usr/bin";

    expect(
      tokensavePlugin.getInstallRequirements?.({
        companionPath: companionDir,
        config: makeCtx(companionDir).config,
      })[0]?.command,
    ).toBe("cargo install --locked tokensave --version 7.15.0");
    expect(rustcVersionMock).not.toHaveBeenCalled();
  });

  test("installs with brew when Rust is below the pinned release's minimum", async () => {
    tokensaveDeps.rustcVersion = () => ({ ok: true, stderr: "", stdout: "rustc 1.94.0" });
    tokensaveDeps.isCommandOnPath = (command) => command === "brew" || command === "cargo";
    tokensaveDeps.pathValue = () => "/opt/homebrew/bin:/usr/bin";
    const [requirement] = tokensavePlugin.getInstallRequirements!({
      config: makeCtx("/tmp/acme").config,
    });

    const stderr = spyOn(process.stderr, "write").mockImplementation(() => true);
    try {
      await requirement!.install();
    } finally {
      stderr.mockRestore();
    }

    expect(runCommandMock.mock.calls).toEqual([
      ["brew", ["install", "aovestdipaperino/tap/tokensave"]],
    ]);
  });

  test("rejects cargo installation when Rust is below the minimum", async () => {
    const companionDir = await fs.mkdtemp(path.join(os.tmpdir(), "mate-ts-"));
    const repoDir = await fs.mkdtemp(path.join(os.tmpdir(), "mate-repo-"));
    tempRoots.push(companionDir, repoDir);

    runMock = mock<typeof tokensaveDeps.run>((args: string[]) => {
      if (args[0] === "--version") return { ok: false, stderr: "", stdout: "" };
      return { ok: true, stderr: "", stdout: "" };
    });
    tokensaveDeps.run = runMock;
    tokensaveDeps.rustcVersion = () => ({
      ok: true,
      stderr: "",
      stdout: "rustc 1.94.0 (abc 2026-01-01)",
    });
    tokensaveDeps.isCommandOnPath = (command) => command === "cargo";
    tokensaveDeps.pathValue = () => "/usr/bin";

    const stderrWrites: string[] = [];
    const originalStderrWrite = process.stderr.write.bind(process.stderr);
    process.stderr.write = ((chunk: string | Uint8Array) => {
      stderrWrites.push(String(chunk));
      return true;
    }) as typeof process.stderr.write;

    try {
      await tokensavePlugin.apply(
        makeCtx(companionDir, { repoPath: repoDir, providers: ["claude"] }),
      );
    } finally {
      process.stderr.write = originalStderrWrite;
    }

    expect(runCommandMock).not.toHaveBeenCalled();
    expect(stderrWrites.join("")).toContain(
      `TokenSave requires Rust ${TOKENSAVE_MIN_RUST_VERSION} or newer`,
    );
    expect(stderrWrites.join("")).toContain("Upgrade Rust");
  });

  test("stops before init when tokensave is missing and no installer is available", async () => {
    const companionDir = await fs.mkdtemp(path.join(os.tmpdir(), "mate-ts-"));
    const repoDir = await fs.mkdtemp(path.join(os.tmpdir(), "mate-repo-"));
    tempRoots.push(companionDir, repoDir);

    runMock = mock<typeof tokensaveDeps.run>((args: string[]) => {
      if (args[0] === "--version") {
        return { ok: false, stderr: "", stdout: "" };
      }
      return { ok: true, stderr: "", stdout: "" };
    });
    tokensaveDeps.run = runMock;

    const ctx = makeCtx(companionDir, { repoPath: repoDir, providers: ["claude"] });
    await tokensavePlugin.apply(ctx);

    expect(runCommandMock).not.toHaveBeenCalled();
    expect(runMock.mock.calls.map((call) => call[0][0])).toEqual(["--version"]);
  });

  test("runs in the working repo directory", async () => {
    const companionDir = await fs.mkdtemp(path.join(os.tmpdir(), "mate-ts-"));
    const repoDir = await fs.mkdtemp(path.join(os.tmpdir(), "mate-repo-"));
    tempRoots.push(companionDir, repoDir);

    const ctx = makeCtx(companionDir, { repoPath: repoDir, providers: ["claude"] });
    await tokensavePlugin.apply(ctx);

    for (const call of runMock.mock.calls) {
      expect(call[1]).toBe(repoDir);
    }
  });

  test("does not run the native agent installer during sync", async () => {
    const companionDir = await fs.mkdtemp(path.join(os.tmpdir(), "mate-ts-"));
    const repoDir = await fs.mkdtemp(path.join(os.tmpdir(), "mate-repo-"));
    tempRoots.push(companionDir, repoDir);

    const ctx = makeCtx(companionDir, {
      repoPath: repoDir,
      providers: ["claude", "opencode"],
      mode: "sync",
    });
    await tokensavePlugin.apply(ctx);

    expect(runMock.mock.calls.map((call) => call[0][0])).toEqual(["--version"]);
  });

  test("setup never installs TokenSave for a member who declined it", async () => {
    const companionDir = await fs.mkdtemp(path.join(os.tmpdir(), "mate-ts-"));
    tempRoots.push(companionDir);
    runMock.mockImplementation(() => ({ ok: false, stderr: "not found", stdout: "" }));
    tokensaveDeps.isCommandOnPath = () => true;
    tokensaveDeps.readMemberChoices = async () => ({ tokensave: "declined" });

    await tokensavePlugin.apply(makeCtx(companionDir, { providers: ["claude"], mode: "setup" }));

    expect(runCommandMock).not.toHaveBeenCalled();
    expect(runShellCommandMock).not.toHaveBeenCalled();
  });

  test("a launch sync never installs a missing TokenSave", async () => {
    const companionDir = await fs.mkdtemp(path.join(os.tmpdir(), "mate-ts-"));
    tempRoots.push(companionDir);
    runMock.mockImplementation(() => ({ ok: false, stderr: "not found", stdout: "" }));
    tokensaveDeps.isCommandOnPath = () => true;

    await tokensavePlugin.apply(makeCtx(companionDir, { providers: ["claude"], mode: "sync" }));

    expect(runCommandMock).not.toHaveBeenCalled();
    expect(runShellCommandMock).not.toHaveBeenCalled();
  });

  test("contributes no hooks on a machine without TokenSave, keeping the MCP entry", async () => {
    const emptyBin = await fs.mkdtemp(path.join(os.tmpdir(), "mate-ts-empty-bin-"));
    tempRoots.push(emptyBin);
    const previous = process.env.PATH;
    process.env.PATH = emptyBin;
    try {
      const byRuntime = await tokensavePlugin.getRuntimeContributions!(
        makeCtx("/companion", { providers: ["claude"] }),
      );
      expect(byRuntime.claude?.hookGroups).toEqual([]);
      expect(byRuntime.claude?.mcpServers).toHaveLength(1);
    } finally {
      process.env.PATH = previous;
    }
  });

  test("declares MCP, hook, and permission contributions per runtime", async () => {
    const bin = await fs.mkdtemp(path.join(os.tmpdir(), "mate-ts-bin-"));
    tempRoots.push(bin);
    await fs.writeFile(path.join(bin, "tokensave"), "#!/bin/sh\n", { mode: 0o755 });
    const previous = process.env.PATH;
    process.env.PATH = bin;
    const byRuntime = await Promise.resolve(
      tokensavePlugin.getRuntimeContributions!(
        makeCtx("/companion", { providers: ["claude", "opencode"] }),
      ),
    ).finally(() => {
      process.env.PATH = previous;
    });

    expect(byRuntime.claude?.mcpServers).toEqual([
      { name: "tokensave", command: "tokensave", args: ["serve"] },
    ]);
    expect(byRuntime.opencode?.mcpServers).toEqual([
      { name: "tokensave", command: "tokensave", args: ["serve"] },
    ]);
    expect(byRuntime.opencode?.hookGroups).toBeUndefined();

    const hookGroups = byRuntime.claude?.hookGroups ?? [];
    expect(hookGroups.map((hook) => hook.event)).toEqual([
      "PreToolUse",
      "UserPromptSubmit",
      "Stop",
    ]);
    for (const hook of hookGroups) {
      expect(hook.marker).toBe("tokensave");
      expect(hook.group.hooks?.[0]?.command).toContain("tokensave");
    }

    expect(byRuntime.claude?.permissionEntries).toEqual(["mcp__tokensave__*"]);
  });

  test("contributes no branch-tracking hook group, plugin, or MCP entry", async () => {
    const ctx = makeCtx("/companion", { providers: ["claude", "opencode"] });
    const byRuntime = tokensavePlugin.getRuntimeContributions!(ctx);

    for (const contributions of Object.values(byRuntime)) {
      expect(JSON.stringify(contributions)).not.toContain("branch");
      expect((contributions as { plugins?: unknown[] }).plugins ?? []).toEqual([]);
    }
  });

  test("keeps passing --git-hook no to the native installer", async () => {
    const companionDir = await fs.mkdtemp(path.join(os.tmpdir(), "mate-ts-"));
    const repoDir = await fs.mkdtemp(path.join(os.tmpdir(), "mate-repo-"));
    tempRoots.push(companionDir, repoDir);

    await tokensavePlugin.apply(
      makeCtx(companionDir, { repoPath: repoDir, providers: ["claude", "opencode"] }),
    );

    const installCalls = runMock.mock.calls.filter((c) => c[0][0] === "install");
    expect(installCalls.length).toBe(2);
    for (const call of installCalls) {
      const args = call[0] as string[];
      expect(args[args.indexOf("--git-hook") + 1]).toBe("no");
    }
  });

  test("invokes no tokensave branch subcommand", async () => {
    const companionDir = await fs.mkdtemp(path.join(os.tmpdir(), "mate-ts-"));
    const repoDir = await fs.mkdtemp(path.join(os.tmpdir(), "mate-repo-"));
    tempRoots.push(companionDir, repoDir);
    await fs.mkdir(path.join(repoDir, TOKENSAVE_STORE_DIR), { recursive: true });
    await fs.writeFile(
      path.join(repoDir, TOKENSAVE_STORE_DIR, TOKENSAVE_STORE_CONFIG_FILE),
      "{}\n",
      "utf8",
    );

    const ctx = makeCtx(companionDir, { repoPath: repoDir, providers: ["claude", "opencode"] });
    await tokensavePlugin.apply(ctx);
    await tokensavePlugin.teardown!(ctx);

    expect(runMock.mock.calls.some((c) => (c[0] as string[]).includes("branch"))).toBe(false);
  });

  test("apply does not write companion runtime config directly", async () => {
    const companionDir = await fs.mkdtemp(path.join(os.tmpdir(), "mate-ts-"));
    tempRoots.push(companionDir);

    await tokensavePlugin.apply(makeCtx(companionDir, { providers: ["claude", "opencode"] }));

    await expect(
      fs.access(path.join(companionDir, ".claude", "settings.local.json")),
    ).rejects.toThrow();
    await expect(fs.access(path.join(companionDir, ".mcp.json"))).rejects.toThrow();
    await expect(
      fs.access(path.join(companionDir, ".opencode", "opencode.json")),
    ).rejects.toThrow();
  });
});

describe("tokensavePlugin.teardown", () => {
  let runMock: Mock<typeof tokensaveDeps.run>;

  beforeEach(() => {
    runMock = mock<typeof tokensaveDeps.run>(() => ({ ok: true, stderr: "", stdout: "" }));
    tokensaveDeps.run = runMock;
  });

  test("no-ops when repoPath is undefined", async () => {
    const companionDir = await fs.mkdtemp(path.join(os.tmpdir(), "mate-ts-"));
    tempRoots.push(companionDir);
    const ctx = makeCtx(companionDir);
    await tokensavePlugin.teardown(ctx);
    expect(runMock).not.toHaveBeenCalled();
  });

  test("removes the store without invoking the local agent uninstaller", async () => {
    const companionDir = await fs.mkdtemp(path.join(os.tmpdir(), "mate-ts-"));
    const repoDir = await fs.mkdtemp(path.join(os.tmpdir(), "mate-repo-"));
    // Create the store directory
    await fs.mkdir(path.join(repoDir, TOKENSAVE_STORE_DIR));
    tempRoots.push(companionDir, repoDir);

    const ctx = makeCtx(companionDir, { repoPath: repoDir, providers: ["claude", "opencode"] });
    await tokensavePlugin.teardown(ctx);

    const uninstallCalls = runMock.mock.calls.filter((c) => c[0][0] === "uninstall");
    expect(uninstallCalls.length).toBe(0);

    // Store should be removed
    await expect(fs.stat(path.join(repoDir, TOKENSAVE_STORE_DIR))).rejects.toThrow();
  });

  test("declared opencode MCP entry drives teardown through the Runtime Surface", async () => {
    const companionDir = await fs.mkdtemp(path.join(os.tmpdir(), "mate-ts-"));
    tempRoots.push(companionDir);

    await fs.mkdir(path.join(companionDir, ".opencode"), { recursive: true });
    await fs.writeFile(
      path.join(companionDir, ".opencode", "opencode.json"),
      JSON.stringify({
        $schema: "https://opencode.ai/config.json",
        mcp: {
          tokensave: { type: "local", command: ["tokensave", "serve"], enabled: true },
          other: { type: "local", command: ["echo", "ok"], enabled: true },
        },
      }),
      "utf8",
    );

    const ctx = makeCtx(companionDir, { providers: ["opencode"] });
    await reconcileOpenCodeContributions(ctx, [
      {
        pluginId: "tokensave",
        enabled: false,
        contributions: (await tokensavePlugin.getRuntimeContributions!(ctx)).opencode!,
      },
    ]);

    const config = JSON.parse(
      await fs.readFile(path.join(companionDir, ".opencode", "opencode.json"), "utf8"),
    );
    expect(config.mcp?.servers?.tokensave).toBeUndefined();
    expect(config.mcp?.servers?.other).toEqual({
      type: "local",
      command: ["echo", "ok"],
      disabled: false,
    });
  });
});

describe("tokensavePlugin.isEnabled", () => {
  test("returns true when tokensave capability is configured", () => {
    expect(
      tokensavePlugin.isEnabled({
        allowedAgents: [],
        capabilities: [{ name: "tokensave" }],
      }),
    ).toBe(true);
  });

  test("returns false when tokensave is not configured", () => {
    expect(
      tokensavePlugin.isEnabled({
        allowedAgents: [],
        capabilities: [{ name: "graphify" }],
      }),
    ).toBe(false);
  });
});

describe("tokensave agent integration install requirements", () => {
  let originalDeps: typeof tokensaveDeps;
  let home: string;

  beforeEach(async () => {
    originalDeps = { ...tokensaveDeps };
    home = await fs.mkdtemp(path.join(os.tmpdir(), "mate-ts-home-"));
    tempRoots.push(home);
    tokensaveDeps.homeDir = () => home;
    tokensaveDeps.env = () => undefined;
    tokensaveDeps.isCommandOnPath = () => false;
  });

  afterEach(() => {
    Object.assign(tokensaveDeps, originalDeps);
  });

  const requirementsFor = (allowedAgents: string[]) =>
    tokensavePlugin.getInstallRequirements?.({
      config: { allowedAgents, capabilities: [{ name: "tokensave" }] },
    }) ?? [];

  test("adds one integration requirement per enabled supported provider", () => {
    const ids = requirementsFor(["opencode", "codex", "claude"]).map((r) => r.id);
    expect(ids).toEqual([
      "capability:tokensave",
      "capability:tokensave:claude",
      "capability:tokensave:opencode",
    ]);
  });

  test("adds no integration requirement for disabled providers", () => {
    expect(requirementsFor(["opencode"]).map((r) => r.id)).not.toContain(
      "capability:tokensave:claude",
    );
  });

  test("detects claude integration from global settings and rules", async () => {
    expect(await isTokensaveAgentIntegrated("claude")).toBe(false);
    await fs.mkdir(path.join(home, ".claude", "rules"), { recursive: true });
    await fs.writeFile(
      path.join(home, ".claude", "settings.json"),
      JSON.stringify({ permissions: { allow: ["mcp__tokensave__*"] } }),
    );
    expect(await isTokensaveAgentIntegrated("claude")).toBe(false);
    await fs.writeFile(path.join(home, ".claude", "rules", "tokensave.md"), "");
    expect(await isTokensaveAgentIntegrated("claude")).toBe(true);
  });

  test("detects opencode integration from global config and rules", async () => {
    const dir = path.join(home, ".config", "opencode");
    await fs.mkdir(dir, { recursive: true });
    await fs.writeFile(path.join(dir, "tokensave.md"), "");
    await fs.writeFile(path.join(dir, "opencode.json"), "{}");
    expect(await isTokensaveAgentIntegrated("opencode")).toBe(false);
    await fs.writeFile(
      path.join(dir, "opencode.json"),
      JSON.stringify({ mcp: { servers: { tokensave: { type: "local" } } } }),
    );
    expect(await isTokensaveAgentIntegrated("opencode")).toBe(true);
  });

  test("accepts the flat mcp entry `tokensave install --agent opencode` writes", async () => {
    const dir = path.join(home, ".config", "opencode");
    await fs.mkdir(dir, { recursive: true });
    await fs.writeFile(path.join(dir, "tokensave.md"), "rules", "utf8");
    await fs.writeFile(
      path.join(dir, "opencode.json"),
      JSON.stringify({ mcp: { tokensave: { type: "local", command: ["tokensave", "serve"] } } }),
    );

    expect(await isTokensaveAgentIntegrated("opencode")).toBe(true);
  });

  test("accepts the OpenCode rules block a newer tokensave writes into AGENTS.md", async () => {
    const dir = path.join(home, ".config", "opencode");
    await fs.mkdir(dir, { recursive: true });
    await fs.writeFile(path.join(dir, "opencode.json"), JSON.stringify({ mcp: { tokensave: {} } }));
    await fs.writeFile(path.join(dir, "AGENTS.md"), "# Acme\n");
    expect(await isTokensaveAgentIntegrated("opencode")).toBe(false);
    await fs.writeFile(
      path.join(dir, "AGENTS.md"),
      "# Acme\n<!-- tokensave rules begin (agent: opencode, v7.17) -->\nrules\n",
    );
    expect(await isTokensaveAgentIntegrated("opencode")).toBe(true);
  });

  /** Files `tokensave install --agent claude` writes into a claude config dir. */
  async function writeClaudeIntegration(dir: string): Promise<void> {
    await fs.mkdir(path.join(dir, "rules"), { recursive: true });
    await fs.writeFile(
      path.join(dir, "settings.json"),
      JSON.stringify({ permissions: { allow: ["mcp__tokensave__*"] } }),
    );
    await fs.writeFile(path.join(dir, "rules", "tokensave.md"), "");
  }

  /** Files `tokensave install --agent opencode` writes into an opencode config dir. */
  async function writeOpencodeIntegration(dir: string, config: string): Promise<void> {
    await fs.mkdir(dir, { recursive: true });
    await fs.writeFile(path.join(dir, "tokensave.md"), "");
    await fs.writeFile(path.join(dir, "opencode.json"), config);
  }

  const flatOpencodeConfig = JSON.stringify({ mcp: { tokensave: {} } });

  test("detects claude integration under CLAUDE_CONFIG_DIR", async () => {
    const dir = path.join(home, "acme-claude");
    await writeClaudeIntegration(dir);
    expect(await isTokensaveAgentIntegrated("claude")).toBe(false);
    tokensaveDeps.env = (name) => (name === "CLAUDE_CONFIG_DIR" ? dir : undefined);
    expect(await isTokensaveAgentIntegrated("claude")).toBe(true);
  });

  test("detects opencode integration under XDG_CONFIG_HOME", async () => {
    const xdg = path.join(home, "acme-xdg");
    await writeOpencodeIntegration(path.join(xdg, "opencode"), flatOpencodeConfig);
    expect(await isTokensaveAgentIntegrated("opencode")).toBe(false);
    tokensaveDeps.env = (name) => (name === "XDG_CONFIG_HOME" ? xdg : undefined);
    expect(await isTokensaveAgentIntegrated("opencode")).toBe(true);
  });

  test("reads an opencode config with comments and trailing commas", async () => {
    await writeOpencodeIntegration(
      path.join(home, ".config", "opencode"),
      '{\n  // acme\n  "mcp": { "tokensave": { "type": "local", }, },\n}\n',
    );
    expect(await isTokensaveAgentIntegrated("opencode")).toBe(true);
  });

  test("empty config env vars fall back to home", async () => {
    tokensaveDeps.env = () => "";
    await writeClaudeIntegration(path.join(home, ".claude"));
    await writeOpencodeIntegration(path.join(home, ".config", "opencode"), flatOpencodeConfig);
    expect(await isTokensaveAgentIntegrated("claude")).toBe(true);
    expect(await isTokensaveAgentIntegrated("opencode")).toBe(true);
  });

  test("install runs tokensave install for the agent without git hooks", async () => {
    const runMock = mock<typeof tokensaveDeps.run>(() => ({ ok: true, stderr: "", stdout: "" }));
    tokensaveDeps.run = runMock;
    const requirement = requirementsFor(["claude"]).find(
      (r) => r.id === "capability:tokensave:claude",
    );
    await requirement?.install();
    expect(runMock.mock.calls[0]?.[0]).toEqual([
      "install",
      "--agent",
      "claude",
      "--git-hook",
      "no",
      "--wildcard-permissions",
    ]);
  });

  test("install throws when tokensave install fails", async () => {
    tokensaveDeps.run = () => ({ ok: false, stderr: "boom", stdout: "" });
    const requirement = requirementsFor(["claude"]).find(
      (r) => r.id === "capability:tokensave:claude",
    );
    await expect(requirement!.install()).rejects.toThrow("boom");
  });
});

describe("isTokensaveIndexed", () => {
  async function makeRepo(): Promise<string> {
    const repoDir = await fs.mkdtemp(path.join(os.tmpdir(), "mate-repo-"));
    tempRoots.push(repoDir);
    return repoDir;
  }

  test("false without a store", async () => {
    expect(await isTokensaveIndexed(await makeRepo())).toBe(false);
  });

  test("false for an empty store, so the next index pass runs init", async () => {
    const repoDir = await makeRepo();
    await fs.mkdir(path.join(repoDir, TOKENSAVE_STORE_DIR));
    expect(await isTokensaveIndexed(repoDir)).toBe(false);
  });

  test("false for a store with config but no database", async () => {
    const repoDir = await makeRepo();
    await fs.mkdir(path.join(repoDir, TOKENSAVE_STORE_DIR));
    await fs.writeFile(
      path.join(repoDir, TOKENSAVE_STORE_DIR, TOKENSAVE_STORE_CONFIG_FILE),
      "{}\n",
    );
    expect(await isTokensaveIndexed(repoDir)).toBe(false);
  });

  test("true once the database exists", async () => {
    const repoDir = await makeRepo();
    await fs.mkdir(path.join(repoDir, TOKENSAVE_STORE_DIR));
    await fs.writeFile(path.join(repoDir, TOKENSAVE_STORE_DIR, "tokensave.db"), "");
    expect(await isTokensaveIndexed(repoDir)).toBe(true);
  });
});

describe("ensureTokensaveBranchingPosture", () => {
  async function makeStore(config?: unknown): Promise<string> {
    const repoDir = await fs.mkdtemp(path.join(os.tmpdir(), "mate-repo-"));
    tempRoots.push(repoDir);
    if (config !== undefined) {
      await fs.mkdir(path.join(repoDir, TOKENSAVE_STORE_DIR), { recursive: true });
      await fs.writeFile(
        path.join(repoDir, TOKENSAVE_STORE_DIR, TOKENSAVE_STORE_CONFIG_FILE),
        typeof config === "string" ? config : JSON.stringify(config, null, 2) + "\n",
        "utf8",
      );
    }
    return repoDir;
  }

  function configPath(repoDir: string): string {
    return path.join(repoDir, TOKENSAVE_STORE_DIR, TOKENSAVE_STORE_CONFIG_FILE);
  }

  function branchMetaPath(repoDir: string): string {
    return path.join(repoDir, TOKENSAVE_STORE_DIR, "branch-meta.json");
  }

  function disabledBranchMetaPath(repoDir: string): string {
    return path.join(repoDir, TOKENSAVE_STORE_DIR, "branch-meta.json.mate-disabled");
  }

  test("writes the single-graph posture once a store exists", async () => {
    const repoDir = await makeStore({ exclude: ["dist"] });

    await ensureTokensaveBranchingPosture(repoDir);

    const config = JSON.parse(await fs.readFile(configPath(repoDir), "utf8"));
    expect(config.auto_track).toBe(false);
    expect(config.suppress_scope_warning).toBe(true);
  });

  test("preserves keys Mate does not own", async () => {
    const unowned = {
      exclude: ["dist", "node_modules"],
      max_file_size: 1048576,
      artifact_extensions: [".md"],
    };
    const repoDir = await makeStore({ ...unowned, auto_track: true });

    await ensureTokensaveBranchingPosture(repoDir);

    const config = JSON.parse(await fs.readFile(configPath(repoDir), "utf8"));
    expect(config.exclude).toEqual(unowned.exclude);
    expect(config.max_file_size).toBe(unowned.max_file_size);
    expect(config.artifact_extensions).toEqual(unowned.artifact_extensions);
    expect(Object.keys(config).sort()).toEqual(
      [...Object.keys(unowned), "auto_track", "suppress_scope_warning"].sort(),
    );
  });

  test("merges secret-file excludes and keeps the user's excludes", async () => {
    const repoDir = await makeStore({ exclude: ["dist", "**/node_modules/**"] });

    await ensureTokensaveBranchingPosture(repoDir, defaultSecretPolicy());

    const config = JSON.parse(await fs.readFile(configPath(repoDir), "utf8"));
    expect(config.exclude.slice(0, 2)).toEqual(["dist", "**/node_modules/**"]);
    expect(config.exclude).toContain("**/.env");
    expect(config.exclude).toContain("**/.env.*");
  });

  test("lists each secret exclude once across repeated runs", async () => {
    const repoDir = await makeStore({ exclude: ["dist"] });

    await ensureTokensaveBranchingPosture(repoDir, defaultSecretPolicy());
    const first = await fs.readFile(configPath(repoDir), "utf8");
    await ensureTokensaveBranchingPosture(repoDir, defaultSecretPolicy());

    expect(await fs.readFile(configPath(repoDir), "utf8")).toBe(first);
    const exclude: string[] = JSON.parse(first).exclude;
    expect(exclude.filter((entry) => entry === "**/.env")).toHaveLength(1);
  });

  test("an opt-out removes only Mate's secret excludes", async () => {
    const repoDir = await makeStore({ exclude: ["dist"] });
    await ensureTokensaveBranchingPosture(repoDir, parseSecretsConfig({ deny: ["*.secret"] }));

    await ensureTokensaveBranchingPosture(
      repoDir,
      parseSecretsConfig({ guardrails: false, deny: ["*.secret"] }),
    );

    const config = JSON.parse(await fs.readFile(configPath(repoDir), "utf8"));
    expect(config.exclude).toEqual(["dist"]);
  });

  test("leaves excludes alone without a secret policy", async () => {
    const repoDir = await makeStore({ exclude: ["dist", "**/.env"] });

    await ensureTokensaveBranchingPosture(repoDir);

    const config = JSON.parse(await fs.readFile(configPath(repoDir), "utf8"));
    expect(config.exclude).toEqual(["dist", "**/.env"]);
  });

  test("is idempotent across repeated runs", async () => {
    const repoDir = await makeStore({ exclude: ["dist"] });

    await ensureTokensaveBranchingPosture(repoDir);
    const first = await fs.readFile(configPath(repoDir), "utf8");
    await ensureTokensaveBranchingPosture(repoDir);

    expect(await fs.readFile(configPath(repoDir), "utf8")).toBe(first);
  });

  test("deactivates branch metadata without deleting branch databases", async () => {
    const repoDir = await makeStore({ exclude: ["dist"] });
    const branchMeta =
      JSON.stringify(
        {
          default_branch: "main",
          branches: {
            main: { db_file: "tokensave.db" },
            "feature/acme": { db_file: "branches/feature_acme.db" },
          },
        },
        null,
        2,
      ) + "\n";
    const branchDbPath = path.join(repoDir, TOKENSAVE_STORE_DIR, "branches", "feature_acme.db");
    await fs.writeFile(branchMetaPath(repoDir), branchMeta, "utf8");
    await fs.mkdir(path.dirname(branchDbPath), { recursive: true });
    await fs.writeFile(branchDbPath, "branch database", "utf8");

    await ensureTokensaveBranchingPosture(repoDir);
    await ensureTokensaveBranchingPosture(repoDir);

    await expect(fs.access(branchMetaPath(repoDir))).rejects.toThrow();
    expect(await fs.readFile(disabledBranchMetaPath(repoDir), "utf8")).toBe(branchMeta);
    expect(await fs.readFile(branchDbPath, "utf8")).toBe("branch database");
  });

  test("leaves an absent store alone", async () => {
    const repoDir = await makeStore();

    await ensureTokensaveBranchingPosture(repoDir);

    await expect(fs.access(configPath(repoDir))).rejects.toThrow();
  });

  test("leaves an unparseable config untouched", async () => {
    const broken = "{ not json";
    const repoDir = await makeStore(broken);

    await ensureTokensaveBranchingPosture(repoDir);

    expect(await fs.readFile(configPath(repoDir), "utf8")).toBe(broken);
  });

  test("leaves a non-object config untouched", async () => {
    const list = "[1, 2]";
    const repoDir = await makeStore(list);

    await ensureTokensaveBranchingPosture(repoDir);

    expect(await fs.readFile(configPath(repoDir), "utf8")).toBe(list);
  });
});

describe("tokensave branch databases", () => {
  test("no Mate source path invokes tokensave branch removal or gc", async () => {
    const srcRoot = path.resolve(import.meta.dir, "../../..");
    const entries = await fs.readdir(srcRoot, { recursive: true, withFileTypes: true });
    const sources = entries.filter(
      (entry) =>
        entry.isFile() &&
        /\.tsx?$/.test(entry.name) &&
        !/\.test\.tsx?$/.test(entry.name) &&
        !entry.name.endsWith(".d.ts"),
    );
    expect(sources.length).toBeGreaterThan(0);

    const offenders: string[] = [];
    for (const entry of sources) {
      const file = path.join(entry.parentPath, entry.name);
      const content = await fs.readFile(file, "utf8");
      if (/\bbranch\s+(remove|removeall|gc)\b/.test(content) || /\[\s*"branch"/.test(content)) {
        offenders.push(path.relative(srcRoot, file));
      }
    }

    expect(offenders).toEqual([]);
  });
});
