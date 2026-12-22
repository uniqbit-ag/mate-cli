import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const isWindows = process.platform === "win32";

/**
 * Writes a test program `name` into `dir` that runs the JavaScript `source` with this Bun, and
 * returns the path that starts it.
 *
 * macOS and Linux get an executable script. Windows starts only files with an executable
 * extension, and a process started without a shell finds only `.exe` and `.com` files there, so
 * Windows gets `<name>.exe`: a launcher that runs `<name>.mjs` beside it.
 */
export function writeExecutable(dir: string, name: string, source: string): string {
  fs.mkdirSync(dir, { recursive: true });
  const file = executablePath(dir, name);
  if (!isWindows) {
    fs.writeFileSync(file, `#!${shebangBun()}\n${source}`, { mode: 0o755 });
    return file;
  }
  fs.writeFileSync(executableScript(dir, name), source);
  fs.rmSync(file, { force: true });
  try {
    fs.linkSync(windowsLauncher(), file);
  } catch {
    fs.copyFileSync(windowsLauncher(), file);
  }
  return file;
}

/** The path that starts the program `writeExecutable` writes as `name` into `dir`. */
export function executablePath(dir: string, name: string): string {
  return path.join(dir, isWindows ? `${name}.exe` : name);
}

/**
 * The file that holds the program's JavaScript, for a caller that runs it with Bun itself rather
 * than through a command lookup: the script on macOS and Linux, `<name>.mjs` on Windows.
 */
export function executableScript(dir: string, name: string): string {
  return path.join(dir, isWindows ? `${name}.mjs` : name);
}

/** A shebang line cannot hold a space, and a program named `bun` must not find itself. */
function shebangBun(): string {
  return /\s/.test(process.execPath) ? "/usr/bin/env bun" : process.execPath;
}

/** Names the launcher the test runner built, so that no test spends its own time limit on it. */
export const TEST_LAUNCHER_ENV = "MATE_TEST_LAUNCHER";

let launcher: string | undefined;

function windowsLauncher(): string {
  launcher ??= process.env[TEST_LAUNCHER_ENV];
  if (launcher && fs.existsSync(launcher)) return launcher;
  launcher = buildWindowsLauncher(fs.mkdtempSync(path.join(os.tmpdir(), "mate-test-launcher-")));
  return launcher;
}

/** Builds a Bun executable into `dir` that runs the `.mjs` beside its own path. */
export function buildWindowsLauncher(dir: string): string {
  const entry = path.join(dir, "launcher.mjs");
  fs.writeFileSync(
    entry,
    [
      'import { spawnSync } from "node:child_process";',
      'const script = process.execPath.replace(/\\.exe$/i, ".mjs");',
      `const result = spawnSync(${JSON.stringify(process.execPath)}, [script, ...process.argv.slice(2)], {`,
      '  stdio: "inherit",',
      "});",
      "process.exit(result.status ?? 1);",
      "",
    ].join("\n"),
  );
  const output = path.join(dir, "launcher.exe");
  const built = spawnSync(process.execPath, ["build", "--compile", entry, "--outfile", output], {
    encoding: "utf8",
  });
  if (built.status !== 0) {
    throw new Error(`bun build --compile failed for the test launcher:\n${built.stderr}`);
  }
  return output;
}
