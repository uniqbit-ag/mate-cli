import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { afterEach, describe, expect, test } from "bun:test";

const roots: string[] = [];
const bootstrap = path.join(import.meta.dirname, "..", "cli-bootstrap.cjs");

afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => fs.rm(root, { recursive: true, force: true })));
});

async function fixture(): Promise<{ root: string; bin: string; bun: string; capture: string }> {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "mate-bootstrap-"));
  roots.push(root);
  const bin = path.join(root, "bin");
  const bun = path.join(root, "bun-installed");
  const capture = path.join(root, "capture");
  await fs.mkdir(bin);
  const bunScript = [
    "#!/bin/sh",
    'if [ "$1" = "--version" ]; then exit 0; fi',
    'printf "%s\\n" "$@" > "$BUN_CAPTURE"',
    "exit 0",
    "",
  ].join("\n");
  await fs.writeFile(bun, bunScript);
  await fs.chmod(bun, 0o755);
  return { root, bin, bun, capture };
}

function run(entry: Awaited<ReturnType<typeof fixture>>, args: string[] = []) {
  // The fixture HOME's ~/.bun/bin is the install location under test.
  const { BUN_INSTALL: _bunInstall, ...inherited } = process.env;
  return spawnSync(process.execPath, [bootstrap, ...args], {
    env: {
      ...inherited,
      HOME: entry.root,
      PATH: `${entry.bin}${path.delimiter}/usr/bin:/bin`,
      BUN_CAPTURE: entry.capture,
    },
    encoding: "utf8",
  });
}

describe("Node package bootstrap", () => {
  test("delegates directly when Bun is already available", async () => {
    const entry = await fixture();
    await fs.copyFile(entry.bun, path.join(entry.bin, "bun"));
    const result = run(entry, ["--version"]);
    expect(result.status).toBe(0);
    expect(await fs.readFile(entry.capture, "utf8")).toContain("--version");
  });

  test("reports a failed bootstrap when the installer does not provide Bun", async () => {
    const entry = await fixture();
    const installer =
      process.platform === "darwin" ? "brew" : process.platform === "win32" ? "powershell" : "sh";
    await fs.writeFile(path.join(entry.bin, installer), "#!/bin/sh\nexit 0\n");
    await fs.chmod(path.join(entry.bin, installer), 0o755);
    const result = run(entry, ["install", "--yes"]);
    expect(result.status).toBe(1);
    expect(result.stderr).toContain("still unavailable");
  });

  test("a launch-agent --yes does not authorize Bun installation", async () => {
    const entry = await fixture();
    const installer =
      process.platform === "darwin" ? "brew" : process.platform === "win32" ? "powershell" : "sh";
    const marker = path.join(entry.root, "installer-ran");
    await fs.writeFile(
      path.join(entry.bin, installer),
      `#!/bin/sh\nprintf installed > ${JSON.stringify(marker)}\nexit 0\n`,
    );
    await fs.chmod(path.join(entry.bin, installer), 0o755);

    const result = run(entry, ["opencode", "--", "--yes"]);

    expect(result.status).toBe(1);
    expect(result.stderr).toContain("mate install --yes");
    await expect(fs.access(marker)).rejects.toThrow();
  });

  test.each([
    [["--yes", "--yes=false"], false],
    [["--yes=false"], false],
    [["--yes=false", "--yes"], true],
    [["--yes=true"], true],
  ])("the last --yes decides whether Bun is installed: %j", async (flags, installs) => {
    const entry = await fixture();
    const installer =
      process.platform === "darwin" ? "brew" : process.platform === "win32" ? "powershell" : "sh";
    const marker = path.join(entry.root, "installer-ran");
    await fs.writeFile(
      path.join(entry.bin, installer),
      `#!/bin/sh\nprintf installed > ${JSON.stringify(marker)}\nexit 0\n`,
    );
    await fs.chmod(path.join(entry.bin, installer), 0o755);

    const result = run(entry, ["install", ...flags]);

    expect(result.status).toBe(1);
    expect(await fs.exists(marker)).toBe(installs);
  });

  test("without a TTY a plain command explains how to set Mate up instead of reporting a declined install", async () => {
    const entry = await fixture();
    for (const args of [["--version"], ["--help"]]) {
      const result = run(entry, args);
      expect(result.status).toBe(1);
      expect(result.stderr).toContain("mate runs on Bun, which is not installed yet.");
      expect(result.stderr).toContain("mate install --yes");
      expect(result.stderr).not.toContain("declined");
    }
  });

  test("delegates in the same run when the installer puts Bun under ~/.bun/bin only", async () => {
    const entry = await fixture();
    const installer =
      process.platform === "darwin" ? "brew" : process.platform === "win32" ? "powershell" : "sh";
    const bunBin = path.join(entry.root, ".bun", "bin");
    const installerScript = [
      "#!/bin/sh",
      `mkdir -p ${JSON.stringify(bunBin)}`,
      `cp ${JSON.stringify(entry.bun)} ${JSON.stringify(path.join(bunBin, "bun"))}`,
      `chmod +x ${JSON.stringify(path.join(bunBin, "bun"))}`,
      "exit 0",
      "",
    ].join("\n");
    await fs.writeFile(path.join(entry.bin, installer), installerScript);
    await fs.chmod(path.join(entry.bin, installer), 0o755);

    const result = run(entry, ["install", "--yes"]);

    expect(result.stderr).not.toContain("still unavailable");
    expect(result.status).toBe(0);
    expect(result.stderr).toContain(`Bun installed to ${bunBin}, which is not on PATH yet.`);
    expect(result.stderr).toContain("mate continues with it for this run");
    const forwarded = await fs.readFile(entry.capture, "utf8");
    expect(forwarded).toContain("install");
    expect(forwarded).toContain("--yes");
  });

  test("uses a Bun under ~/.bun/bin that is not on PATH without reinstalling", async () => {
    const entry = await fixture();
    const bunBin = path.join(entry.root, ".bun", "bin");
    await fs.mkdir(bunBin, { recursive: true });
    await fs.copyFile(entry.bun, path.join(bunBin, "bun"));
    await fs.chmod(path.join(bunBin, "bun"), 0o755);

    const result = run(entry, ["--version"]);

    expect(result.status).toBe(0);
    expect(await fs.readFile(entry.capture, "utf8")).toContain("--version");
  });

  test("delegates after a successful platform installer", async () => {
    const entry = await fixture();
    const installer =
      process.platform === "darwin" ? "brew" : process.platform === "win32" ? "powershell" : "sh";
    const installerScript = [
      "#!/bin/sh",
      `cp ${JSON.stringify(entry.bun)} ${JSON.stringify(path.join(entry.bin, "bun"))}`,
      `chmod +x ${JSON.stringify(path.join(entry.bin, "bun"))}`,
      "exit 0",
      "",
    ].join("\n");
    await fs.writeFile(path.join(entry.bin, installer), installerScript);
    await fs.chmod(path.join(entry.bin, installer), 0o755);
    const result = run(entry, ["install", "--yes"]);
    expect(result.status).toBe(0);
    expect(result.stderr).toContain("Installing Bun:");
    expect(result.stderr).toContain("Bun installed; it is on PATH.");
    expect(result.stderr).not.toContain("not on PATH");
    const forwarded = await fs.readFile(entry.capture, "utf8");
    expect(forwarded).toContain("install");
    expect(forwarded).toContain("--yes");
  });

  test("reports an ordinary Bun exit status unchanged", async () => {
    const entry = await fixture();
    await fs.writeFile(
      entry.bun,
      '#!/bin/sh\nif [ "$1" = "--version" ]; then exit 0; fi\nexit 7\n',
    );
    await fs.chmod(entry.bun, 0o755);
    await fs.copyFile(entry.bun, path.join(entry.bin, "bun"));
    await fs.chmod(path.join(entry.bin, "bun"), 0o755);

    expect(run(entry)).toMatchObject({ status: 7 });
  });

  test.each(["SIGINT", "SIGTERM"] as const)("forwards %s to the Bun child", async (signal) => {
    const entry = await fixture();
    const signalCapture = path.join(entry.root, "signal");
    const startedCapture = path.join(entry.root, "started");
    const script = [
      "#!/bin/sh",
      'if [ "$1" = "--version" ]; then exit 0; fi',
      // Trap before announcing the start: a signal between the two would kill the shell.
      `trap 'printf "%s\\n" "$0" > ${JSON.stringify(signalCapture)}; exit 0' INT TERM`,
      `printf "started\\n" > ${JSON.stringify(startedCapture)}`,
      "while :; do sleep 1; done",
      "",
    ].join("\n");
    await fs.writeFile(entry.bun, script);
    await fs.chmod(entry.bun, 0o755);
    await fs.copyFile(entry.bun, path.join(entry.bin, "bun"));
    await fs.chmod(path.join(entry.bin, "bun"), 0o755);

    // As in `run`: a set BUN_INSTALL would resolve the real Bun, not the fixture's.
    const { BUN_INSTALL: _bunInstall, ...inherited } = process.env;
    const child = spawn(process.execPath, [bootstrap], {
      env: {
        ...inherited,
        HOME: entry.root,
        PATH: `${entry.bin}${path.delimiter}/usr/bin:/bin`,
      },
      stdio: "ignore",
    });
    const closed = new Promise<number>((resolve) =>
      child.on("close", (status) => resolve(status ?? 1)),
    );
    const deadline = Date.now() + 5_000;
    while (Date.now() < deadline) {
      try {
        await fs.access(startedCapture);
        break;
      } catch {
        await new Promise((resolve) => setTimeout(resolve, 25));
      }
    }

    child.kill(signal);
    expect(await closed).toBe(0);
    expect(await fs.readFile(signalCapture, "utf8")).toContain("bun");
  });
});
