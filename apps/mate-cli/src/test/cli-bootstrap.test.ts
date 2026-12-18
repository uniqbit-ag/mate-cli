import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { afterEach, describe, expect, test } from "bun:test";

import { executablePath, writeExecutable } from "../../../../test/executable";

const roots: string[] = [];
const bootstrap = path.join(import.meta.dirname, "..", "cli-bootstrap.cjs");
const isWindows = process.platform === "win32";
const installer = process.platform === "darwin" ? "brew" : isWindows ? "powershell" : "sh";
/** Only the fixture's programs: no real installer may run. Windows needs nothing else on PATH. */
const SYSTEM_PATH = isWindows ? [] : ["/usr/bin", "/bin"];

afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => fs.rm(root, { recursive: true, force: true })));
});

interface Fixture {
  root: string;
  bin: string;
  /** Holds a Bun stand-in that an installer stand-in copies into place. */
  bunTemplate: string;
  capture: string;
}

/** A Bun stand-in: answers `--version`, records any other arguments, and exits with `status`. */
const bunSource = (status = 0) =>
  [
    'import fs from "node:fs";',
    'if (process.argv[2] === "--version") process.exit(0);',
    'fs.writeFileSync(process.env.BUN_CAPTURE, process.argv.slice(2).map((arg) => arg + "\\n").join(""));',
    `process.exit(${status});`,
    "",
  ].join("\n");

async function fixture(): Promise<Fixture> {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "mate-bootstrap-"));
  roots.push(root);
  const bin = path.join(root, "bin");
  const bunTemplate = path.join(root, "bun-installed");
  const capture = path.join(root, "capture");
  await fs.mkdir(bin);
  writeExecutable(bunTemplate, "bun", bunSource());
  return { root, bin, bunTemplate, capture };
}

/** Puts the Bun stand-in into `dir`, as Bun's installer would. */
async function installBunInto(entry: Fixture, dir: string): Promise<void> {
  await fs.cp(entry.bunTemplate, dir, { recursive: true });
}

/** An installer stand-in that runs `source` and exits with 0. */
function writeInstaller(entry: Fixture, source: string): void {
  writeExecutable(entry.bin, installer, `${source}\nprocess.exit(0);\n`);
}

/** An installer stand-in that copies the Bun stand-in into `dir`. */
function writeBunInstaller(entry: Fixture, dir: string): void {
  writeInstaller(
    entry,
    [
      'import fs from "node:fs";',
      `fs.cpSync(${JSON.stringify(entry.bunTemplate)}, ${JSON.stringify(dir)}, { recursive: true });`,
    ].join("\n"),
  );
}

function fixtureEnv(entry: Fixture): NodeJS.ProcessEnv {
  // The fixture HOME's ~/.bun/bin is the install location under test.
  const { BUN_INSTALL: _bunInstall, ...inherited } = process.env;
  return {
    ...inherited,
    HOME: entry.root,
    USERPROFILE: entry.root,
    PATH: [entry.bin, ...SYSTEM_PATH].join(path.delimiter),
    BUN_CAPTURE: entry.capture,
  };
}

function run(entry: Fixture, args: string[] = []) {
  return spawnSync(process.execPath, [bootstrap, ...args], {
    env: fixtureEnv(entry),
    encoding: "utf8",
  });
}

describe("Node package bootstrap", () => {
  test("delegates directly when Bun is already available", async () => {
    const entry = await fixture();
    await installBunInto(entry, entry.bin);
    const result = run(entry, ["--version"]);
    expect(result.status).toBe(0);
    expect(await fs.readFile(entry.capture, "utf8")).toContain("--version");
  });

  test("reports a failed bootstrap when the installer does not provide Bun", async () => {
    const entry = await fixture();
    writeInstaller(entry, "");
    const result = run(entry, ["install", "--yes"]);
    expect(result.status).toBe(1);
    expect(result.stderr).toContain("still unavailable");
  });

  test("a launch-agent --yes does not authorize Bun installation", async () => {
    const entry = await fixture();
    const marker = path.join(entry.root, "installer-ran");
    writeInstaller(
      entry,
      `require("node:fs").writeFileSync(${JSON.stringify(marker)}, "installed");`,
    );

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
    const marker = path.join(entry.root, "installer-ran");
    writeInstaller(
      entry,
      `require("node:fs").writeFileSync(${JSON.stringify(marker)}, "installed");`,
    );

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
    const bunBin = path.join(entry.root, ".bun", "bin");
    writeBunInstaller(entry, bunBin);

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
    await installBunInto(entry, path.join(entry.root, ".bun", "bin"));

    const result = run(entry, ["--version"]);

    expect(result.status).toBe(0);
    expect(await fs.readFile(entry.capture, "utf8")).toContain("--version");
  });

  test("delegates after a successful platform installer", async () => {
    const entry = await fixture();
    writeBunInstaller(entry, entry.bin);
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
    writeExecutable(entry.bin, "bun", bunSource(7));

    expect(run(entry)).toMatchObject({ status: 7 });
  });

  // Windows delivers no SIGINT or SIGTERM to a child process: killing it ends it at once.
  test.skipIf(isWindows).each(["SIGINT", "SIGTERM"] as const)(
    "forwards %s to the Bun child",
    async (signal) => {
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
      await fs.writeFile(executablePath(entry.bin, "bun"), script, { mode: 0o755 });

      const child = spawn(process.execPath, [bootstrap], {
        env: fixtureEnv(entry),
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
    },
  );
});
