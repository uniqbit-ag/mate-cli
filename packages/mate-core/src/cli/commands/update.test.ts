import path from "node:path";

import { afterEach, beforeEach, describe, expect, mock, test } from "bun:test";

import { createStartupProgress } from "../../lib/components/startup-progress";
import { publicNpmDeps } from "../../lib/public-npm";
import { isNewer } from "../../lib/update-checker";
import { runUpdateCommand, updateCommandDeps } from "./update";

const realCreateProgress = updateCommandDeps.createProgress;
const realIsNpmManagedInstall = updateCommandDeps.isNpmManagedInstall;
const realRunPostInstall = updateCommandDeps.runPostInstall;
const realUpdateEditorExtension = updateCommandDeps.updateEditorExtension;

function captureStderr(): { chunks: string[]; restore: () => void } {
  const chunks: string[] = [];
  const originalWrite = process.stderr.write;
  process.stderr.write = ((chunk: string | Uint8Array) => {
    chunks.push(chunk.toString());
    return true;
  }) as typeof process.stderr.write;

  return {
    chunks,
    restore: () => {
      process.stderr.write = originalWrite;
    },
  };
}

function captureLogs(): { chunks: string[]; restore: () => void } {
  const chunks: string[] = [];
  const originalLog = console.log;
  console.log = ((...args: unknown[]) => {
    chunks.push(args.join(" "));
  }) as typeof console.log;

  return {
    chunks,
    restore: () => {
      console.log = originalLog;
    },
  };
}

/** Plain progress lines and prompt markers, in the order they happened. */
let transcript: string[] = [];

beforeEach(() => {
  transcript = [];
  const stream = {
    isTTY: false,
    write(chunk: string) {
      transcript.push(chunk.replace(/\n$/, ""));
      return true;
    },
  } as unknown as NodeJS.WriteStream;
  updateCommandDeps.createProgress = (title) => createStartupProgress(title, { stdout: stream });
  updateCommandDeps.fetchLatestVersion = mock(async () => "9.9.9");
  updateCommandDeps.getCurrentVersion = mock(() => "1.0.0");
  updateCommandDeps.isNewer = mock((latest: string, current: string) => latest !== current);
  updateCommandDeps.confirmPrompt = mock(async () => true);
  updateCommandDeps.isNpmManagedInstall = mock(() => true);
  updateCommandDeps.installLatest = mock(() => ({ status: 0, error: undefined }) as never);
  updateCommandDeps.saveUpdateState = mock(async () => {});
  updateCommandDeps.runPostInstall = mock(() => ({ status: 0, error: undefined }) as never);
  updateCommandDeps.updateEditorExtension = mock(() => ({ status: 0, error: undefined }) as never);
});

afterEach(() => {
  mock.restore();
  updateCommandDeps.createProgress = realCreateProgress;
});

describe("runUpdateCommand progress", () => {
  test("prints the registry check above the confirm prompt", async () => {
    updateCommandDeps.confirmPrompt = mock(async () => {
      transcript.push("PROMPT");
      return false;
    });
    const logs = captureLogs();
    const stderr = captureStderr();
    try {
      await runUpdateCommand([]);
    } finally {
      logs.restore();
      stderr.restore();
    }

    expect(transcript).toEqual(["mate · Checking for updates", "  ✓ Checking registry", "PROMPT"]);
  });

  test("labels the npm upgrade as a hand-over that ends with ✓", async () => {
    updateCommandDeps.installLatest = mock(() => {
      transcript.push("NPM");
      return { status: 0, error: undefined } as never;
    });
    const logs = captureLogs();
    try {
      await runUpdateCommand(["--yes"]);
    } finally {
      logs.restore();
    }

    expect(transcript).toEqual([
      "mate · Checking for updates",
      "  ✓ Checking registry",
      "  Upgrading to 9.9.9",
      "NPM",
      "  ✓ Upgrading to 9.9.9",
    ]);
  });

  test("a failed upgrade ends with ✗ and keeps exit code 1", async () => {
    updateCommandDeps.installLatest = mock(() => ({ status: 2, error: undefined }) as never);
    const logs = captureLogs();
    const stderr = captureStderr();
    try {
      await runUpdateCommand(["--yes"]);
    } finally {
      logs.restore();
      stderr.restore();
    }

    expect(transcript.at(-1)).toBe("  ✗ Upgrading to 9.9.9 failed");
    expect(stderr.chunks.join("")).toContain("upgrade command exited with status 2");
    expect(process.exitCode).toBe(1);
  });

  test("an unreachable registry ends the check with ✗ before the error", async () => {
    updateCommandDeps.fetchLatestVersion = mock(async () => {
      throw new Error("offline");
    });
    const stderr = captureStderr();
    try {
      await runUpdateCommand([]);
    } finally {
      stderr.restore();
    }

    expect(transcript).toEqual(["mate · Checking for updates", "  ✗ Checking registry failed"]);
    expect(stderr.chunks.join("")).toContain("could not reach registry");
    expect(process.exitCode).toBe(1);
  });
});

describe("runUpdateCommand for a local test build", () => {
  beforeEach(() => {
    updateCommandDeps.getCurrentVersion = mock(() => "0.20.0-local.0");
    updateCommandDeps.isNewer = isNewer;
  });

  test("treats the same release version as up to date", async () => {
    updateCommandDeps.fetchLatestVersion = mock(async () => "0.20.0");
    const logs = captureLogs();

    try {
      await runUpdateCommand([]);
    } finally {
      logs.restore();
    }

    expect(logs.chunks.join("\n")).toContain("Already up to date.");
    expect(updateCommandDeps.confirmPrompt).not.toHaveBeenCalled();
    expect(process.exitCode).toBe(0);
  });

  test("prints Up to date. for --check on the same release version", async () => {
    updateCommandDeps.fetchLatestVersion = mock(async () => "0.20.0");
    const logs = captureLogs();

    try {
      await runUpdateCommand(["--check"]);
    } finally {
      logs.restore();
    }

    expect(logs.chunks.join("\n")).toContain("Up to date.");
    expect(process.exitCode).toBe(0);
  });

  test("offers a later release version", async () => {
    updateCommandDeps.fetchLatestVersion = mock(async () => "0.21.0");
    updateCommandDeps.confirmPrompt = mock(async () => false);
    const logs = captureLogs();
    const stderr = captureStderr();

    try {
      await runUpdateCommand([]);
    } finally {
      logs.restore();
      stderr.restore();
    }

    const output = logs.chunks.join("\n");
    expect(output).toContain("Current version  0.20.0-local.0");
    expect(output).toContain("Latest version   0.21.0");
    expect(updateCommandDeps.confirmPrompt).toHaveBeenCalledWith("Upgrade 0.21.0?", {
      defaultYes: true,
    });
    expect(stderr.chunks.join("")).toContain(
      "Update declined. Run `mate update --yes` to upgrade without the prompt.",
    );
    expect(process.exitCode).toBe(0);
    expect(output).not.toContain("installation complete");
  });
});

describe("runUpdateCommand", () => {
  test("allows --check outside npm-managed installs and exits 1 when an update is available", async () => {
    const logs = captureLogs();

    try {
      await runUpdateCommand(["--check"]);
    } finally {
      logs.restore();
    }

    expect(updateCommandDeps.isNpmManagedInstall).not.toHaveBeenCalled();
    expect(updateCommandDeps.installLatest).not.toHaveBeenCalled();
    expect(logs.chunks.join("\n")).toContain("mate: update available (1.0.0 → 9.9.9)");
    expect(process.exitCode).toBe(1);
  });

  test("reports a canary update with --check without installing", async () => {
    updateCommandDeps.fetchLatestVersion = mock(async () => "0.16.0-canary.1");
    updateCommandDeps.getCurrentVersion = mock(() => "0.16.0-canary.0");
    const logs = captureLogs();

    try {
      await runUpdateCommand(["--check"]);
    } finally {
      logs.restore();
    }

    expect(logs.chunks.join("\n")).toContain(
      "mate: update available (0.16.0-canary.0 → 0.16.0-canary.1)",
    );
    expect(updateCommandDeps.installLatest).not.toHaveBeenCalled();
    expect(process.exitCode).toBe(1);
  });

  test("prints Up to date. for --check when no update is available", async () => {
    updateCommandDeps.isNewer = mock(() => false);
    const logs = captureLogs();

    try {
      await runUpdateCommand(["--check"]);
    } finally {
      logs.restore();
    }

    expect(logs.chunks.join("\n")).toContain("Up to date.");
    expect(process.exitCode).toBe(0);
  });

  test("saves the fetched version when already up to date", async () => {
    updateCommandDeps.fetchLatestVersion = mock(async () => "1.0.0");
    const logs = captureLogs();

    try {
      await runUpdateCommand([]);
    } finally {
      logs.restore();
    }

    expect(updateCommandDeps.saveUpdateState).toHaveBeenCalledWith("1.0.0");
    expect(logs.chunks.join("\n")).toContain("Already up to date.");
  });

  test("saves the fetched version with --check when up to date", async () => {
    updateCommandDeps.fetchLatestVersion = mock(async () => "1.0.0");
    const logs = captureLogs();

    try {
      await runUpdateCommand(["--check"]);
    } finally {
      logs.restore();
    }

    expect(updateCommandDeps.saveUpdateState).toHaveBeenCalledWith("1.0.0");
    expect(logs.chunks.join("\n")).toContain("Up to date.");
    expect(process.exitCode).toBe(0);
  });

  test("a failed state write keeps the up-to-date result", async () => {
    updateCommandDeps.fetchLatestVersion = mock(async () => "1.0.0");
    updateCommandDeps.saveUpdateState = mock(async () => {
      throw new Error("EROFS");
    });
    const logs = captureLogs();

    try {
      await runUpdateCommand([]);
    } finally {
      logs.restore();
    }

    expect(logs.chunks.join("\n")).toContain("Already up to date.");
    expect(process.exitCode).toBe(0);
  });

  test("installs through npm when the running Mate matches the npm global install", async () => {
    const logs = captureLogs();

    try {
      await runUpdateCommand(["--yes"]);
    } finally {
      logs.restore();
    }

    const output = logs.chunks.join("\n");
    expect(updateCommandDeps.confirmPrompt).not.toHaveBeenCalled();
    expect(updateCommandDeps.isNpmManagedInstall).toHaveBeenCalledTimes(1);
    expect(updateCommandDeps.installLatest).toHaveBeenCalledWith("9.9.9");
    expect(updateCommandDeps.saveUpdateState).toHaveBeenCalledWith("9.9.9");
    expect(updateCommandDeps.runPostInstall).toHaveBeenCalledWith(true);
    expect(updateCommandDeps.updateEditorExtension).toHaveBeenCalledTimes(1);
    expect(output).toContain("Current version  1.0.0");
    expect(output).toContain("Latest version   9.9.9");
    expect(output).toContain("Updated to 9.9.9; installation complete.");
  });

  test("keeps a source entrypoint on the manual recovery path", async () => {
    const originalEntrypoint = process.argv[1];
    const originalManagedInstall = updateCommandDeps.isNpmManagedInstall;
    const originalExecFileSync = publicNpmDeps.execFileSync;
    const originalExistsSync = publicNpmDeps.existsSync;
    const originalRealpathSync = publicNpmDeps.realpathSync;
    const sourceEntrypoint = path.resolve(
      import.meta.dirname,
      "../../../../apps/mate-cli/src/cli.ts",
    );
    const stderr = captureStderr();

    process.argv[1] = sourceEntrypoint;
    updateCommandDeps.isNpmManagedInstall = realIsNpmManagedInstall;
    publicNpmDeps.execFileSync = mock(() => "/tmp/global/node_modules\n");
    publicNpmDeps.existsSync = mock(() => true);
    publicNpmDeps.realpathSync = mock((value: string) => value);

    try {
      await runUpdateCommand(["--yes"]);
    } finally {
      stderr.restore();
      process.argv[1] = originalEntrypoint;
      updateCommandDeps.isNpmManagedInstall = originalManagedInstall;
      publicNpmDeps.execFileSync = originalExecFileSync;
      publicNpmDeps.existsSync = originalExistsSync;
      publicNpmDeps.realpathSync = originalRealpathSync;
    }

    expect(updateCommandDeps.installLatest).not.toHaveBeenCalled();
    expect(stderr.chunks.join("")).toContain(
      "self-update is only supported for npm-installed mate",
    );
    expect(process.exitCode).toBe(1);
  });

  test("installs the exact resolved canary version", async () => {
    updateCommandDeps.fetchLatestVersion = mock(async () => "0.16.0-canary.1");
    updateCommandDeps.getCurrentVersion = mock(() => "0.16.0-canary.0");

    await runUpdateCommand(["--yes"]);

    expect(updateCommandDeps.installLatest).toHaveBeenCalledWith("0.16.0-canary.1");
    expect(updateCommandDeps.saveUpdateState).toHaveBeenCalledWith("0.16.0-canary.1");
  });

  test("runs post-update install from the compiled production entrypoint", () => {
    const originalEntrypoint = process.argv[1];
    const originalSpawn = updateCommandDeps.spawnPostInstall;
    const originalRunPostInstall = updateCommandDeps.runPostInstall;
    const spawn = mock(() => ({ status: 0, error: undefined }) as never);
    const entrypoint = "/opt/mate/dist/cli.mjs";
    process.argv[1] = entrypoint;
    updateCommandDeps.runPostInstall = realRunPostInstall;
    updateCommandDeps.spawnPostInstall = spawn;

    try {
      expect(updateCommandDeps.runPostInstall(true)).toMatchObject({ status: 0 });
    } finally {
      process.argv[1] = originalEntrypoint;
      updateCommandDeps.spawnPostInstall = originalSpawn;
      updateCommandDeps.runPostInstall = originalRunPostInstall;
    }

    expect(spawn).toHaveBeenCalledWith(process.execPath, [entrypoint, "install", "--yes"]);
  });

  test("updates an installed editor extension through the new entrypoint", () => {
    const originalEntrypoint = process.argv[1];
    const originalSpawn = updateCommandDeps.spawnPostInstall;
    const spawn = mock(() => ({ status: 0, error: undefined }) as never);
    const entrypoint = "/opt/mate/dist/cli.mjs";
    process.argv[1] = entrypoint;
    updateCommandDeps.updateEditorExtension = realUpdateEditorExtension;
    updateCommandDeps.spawnPostInstall = spawn;

    try {
      expect(updateCommandDeps.updateEditorExtension()).toMatchObject({ status: 0 });
    } finally {
      process.argv[1] = originalEntrypoint;
      updateCommandDeps.spawnPostInstall = originalSpawn;
    }

    expect(spawn).toHaveBeenCalledWith(process.execPath, [
      entrypoint,
      "vscode",
      "setup",
      "--if-installed",
    ]);
  });

  test("a failed editor extension update warns but keeps the upgrade a success", async () => {
    updateCommandDeps.updateEditorExtension = mock(
      () => ({ status: 1, error: undefined }) as never,
    );
    const stderr = captureStderr();
    const logs = captureLogs();

    try {
      await runUpdateCommand(["--yes"]);
    } finally {
      stderr.restore();
      logs.restore();
    }

    expect(logs.chunks.join("\n")).toContain("Updated to 9.9.9; installation complete.");
    expect(stderr.chunks.join("")).toContain("run `mate vscode setup`");
    expect(process.exitCode).toBe(0);
  });

  test("rejects self-update when the running Mate is not npm-managed", async () => {
    updateCommandDeps.isNpmManagedInstall = mock(() => false);
    const stderr = captureStderr();

    try {
      await runUpdateCommand(["--yes"]);
    } finally {
      stderr.restore();
    }

    const output = stderr.chunks.join("");
    expect(updateCommandDeps.installLatest).not.toHaveBeenCalled();
    expect(output).toContain("self-update is only supported for npm-installed mate");
    expect(output).toContain("npm config delete @uniqbit:registry --global");
    expect(output).toContain("npm install -g @uniqbit/mate");
    expect(process.exitCode).toBe(1);
  });

  test("reports a missing npm binary while leaving the install untouched", async () => {
    const missingNpmError = new Error("missing npm") as NodeJS.ErrnoException;
    missingNpmError.code = "ENOENT";
    updateCommandDeps.isNpmManagedInstall = mock(() => {
      throw missingNpmError;
    });
    const stderr = captureStderr();

    try {
      await runUpdateCommand(["--yes"]);
    } finally {
      stderr.restore();
    }

    const output = stderr.chunks.join("");
    expect(updateCommandDeps.installLatest).not.toHaveBeenCalled();
    expect(output).toContain("npm is required for self-update but was not found on PATH");
    expect(output).toContain("npm install -g @uniqbit/mate");
    expect(process.exitCode).toBe(1);
  });

  test("does no OpenCode plugin cache work and hints at restarting OpenCode services", async () => {
    const logs = captureLogs();
    const stderr = captureStderr();

    try {
      await runUpdateCommand(["--yes"]);
    } finally {
      logs.restore();
      stderr.restore();
    }

    expect("warmOpenCodePluginCache" in updateCommandDeps).toBe(false);
    expect(stderr.chunks.join("")).not.toContain("pre-fetch");
    const output = logs.chunks.join("\n");
    expect(output).toContain("Updated to 9.9.9; installation complete.");
    expect(output).toContain("opencode service restart");
    expect(process.exitCode).toBe(0);
  });

  test("reports an incomplete installation when post-update install fails", async () => {
    updateCommandDeps.runPostInstall = mock(() => ({ status: 1, error: undefined }) as never);
    const stderr = captureStderr();

    try {
      await runUpdateCommand(["--yes"]);
    } finally {
      stderr.restore();
    }

    expect(updateCommandDeps.saveUpdateState).toHaveBeenCalledWith("9.9.9");
    expect(stderr.chunks.join(" ")).toContain("installation is incomplete");
    expect(process.exitCode).toBe(1);
  });
});
