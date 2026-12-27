#!/usr/bin/env node
const { execFileSync, spawn } = require("node:child_process");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const readline = require("node:readline");

// Windows starts a bare name from the current folder before PATH, unless this variable exists.
// `mate` marks it as set here, so that agents and shells start without it.
if (process.platform === "win32") process.env.NoDefaultCurrentDirectoryInExePath ??= "mate";

function runsBun(command) {
  try {
    execFileSync(command, ["--version"], { stdio: "ignore" });
    return true;
  } catch {
    return false;
  }
}

function bunInstallBinDir() {
  const root = process.env.BUN_INSTALL || path.join(os.homedir(), ".bun");
  return path.join(root, "bin");
}

/**
 * The Bun command to delegate to, or null when there is none. The installer
 * only edits shell profiles, so a Bun installed this run (or by an earlier run
 * whose PATH change the current shell never picked up) is found at its
 * install location instead of on the inherited PATH.
 */
function resolveBun() {
  if (runsBun("bun")) return "bun";
  const local = path.join(bunInstallBinDir(), process.platform === "win32" ? "bun.exe" : "bun");
  if (fs.existsSync(local) && runsBun(local)) return local;
  return null;
}

function installBun() {
  if (process.platform === "darwin") {
    return {
      preview: "brew install oven-sh/bun/bun",
      command: "brew",
      args: ["install", "oven-sh/bun/bun"],
    };
  }
  if (process.platform === "win32") {
    return {
      preview: 'powershell -ExecutionPolicy Bypass -c "irm bun.sh/install.ps1 | iex"',
      command: "powershell",
      args: ["-ExecutionPolicy", "Bypass", "-c", "irm bun.sh/install.ps1 | iex"],
    };
  }
  return {
    preview: "curl -fsSL https://bun.sh/install | bash",
    command: "sh",
    args: ["-c", "curl -fsSL https://bun.sh/install | bash"],
  };
}

async function confirm(preview) {
  if (!process.stdin.isTTY) return false;
  process.stderr.write(`mate requires Bun. Run:\n  ${preview}\nInstall Bun now? [y/N] `);
  const rl = readline.createInterface({ input: process.stdin, output: process.stderr });
  return new Promise((resolve) => {
    rl.question("", (answer) => {
      rl.close();
      resolve(/^y(es)?$/i.test(answer.trim()));
    });
  });
}

function runProcess(command, args, options) {
  return new Promise((resolve) => {
    let child;
    const forward = (signal) => {
      if (child.exitCode === null) child.kill(signal);
    };
    const cleanup = () => {
      process.off("SIGINT", onInterrupt);
      process.off("SIGTERM", onTerminate);
    };
    const onInterrupt = () => forward("SIGINT");
    const onTerminate = () => forward("SIGTERM");
    // Listen before spawning: a signal in between would kill this process and orphan the child.
    process.on("SIGINT", onInterrupt);
    process.on("SIGTERM", onTerminate);
    child = spawn(command, args, options);
    child.once("error", (error) => {
      cleanup();
      resolve({ error, status: null, signal: null });
    });
    child.once("exit", (status, signal) => {
      cleanup();
      resolve({ status, signal, error: null });
    });
  });
}

function bunInstalledNotice(bun) {
  if (bun === "bun") return "Bun installed; it is on PATH.";
  const dir = path.dirname(bun);
  const onPath = (process.env.PATH || "")
    .split(path.delimiter)
    .some((entry) => entry && path.resolve(entry) === path.resolve(dir));
  if (onPath) return `Bun installed to ${dir}.`;
  return [
    `Bun installed to ${dir}, which is not on PATH yet.`,
    "mate continues with it for this run; open a new shell or add it to PATH to run `bun` directly.",
  ].join("\n");
}

function missingBunHint(preview) {
  return [
    "mate runs on Bun, which is not installed yet.",
    "Set mate up in one step (installs Bun and the rest of mate's requirements):",
    "  mate install --yes",
    "Or install Bun yourself:",
    `  ${preview}`,
    "",
  ].join("\n");
}

function saysYes(args) {
  const last = args.filter((arg) => arg === "--yes" || arg.startsWith("--yes=")).at(-1);
  return last === "--yes" || last === "--yes=true";
}

async function main() {
  let bun = resolveBun();
  if (!bun) {
    const plan = installBun();
    const yes = process.argv[2] === "install" && saysYes(process.argv.slice(3));
    if (!yes) {
      if (!process.stdin.isTTY) {
        process.stderr.write(missingBunHint(plan.preview));
        process.exitCode = 1;
        return;
      }
      if (!(await confirm(plan.preview))) {
        process.stderr.write("Bun installation declined. Re-run with `mate install --yes`.\n");
        process.exitCode = 1;
        return;
      }
    }
    process.stderr.write(`Installing Bun: ${plan.preview}\n`);
    const result = await runProcess(plan.command, plan.args, { stdio: "inherit", shell: false });
    if (result.error || result.signal || result.status !== 0) {
      process.stderr.write(`Bun installation failed. Run manually:\n  ${plan.preview}\n`);
      process.exitCode = result.status || 1;
      return;
    }
    bun = resolveBun();
    if (!bun) {
      process.stderr.write(
        `Bun installation completed but Bun is still unavailable. Run manually:\n  ${plan.preview}\n`,
      );
      process.exitCode = 1;
      return;
    }
    process.stderr.write(`${bunInstalledNotice(bun)}\n`);
  }

  const bunBin = bunInstallBinDir();
  const env = { ...process.env, PATH: `${bunBin}${path.delimiter}${process.env.PATH || ""}` };
  // Callers like the Obsidian panel pass a control pipe on fd 3 (BA
  // pty-bridge resize channel) and announce it via MATE_PTY_CONTROL_FD;
  // string "inherit" only covers fds 0-2 and would sever it. Forwarding is
  // env-gated because shells often have an unrelated fd 3 open, and passing
  // an unpassable descriptor makes spawn fail outright.
  const stdio = ["inherit", "inherit", "inherit"];
  if (env.MATE_PTY_CONTROL_FD === "3") {
    // Consume the marker: nested mate invocations (the bridge re-spawns
    // `mate cap ba <provider>`) have no control pipe of their own and must
    // not attempt the forward.
    delete env.MATE_PTY_CONTROL_FD;
    try {
      fs.fstatSync(3);
      stdio.push(3);
    } catch {}
  }
  const result = await runProcess(
    bun,
    [path.join(__dirname, "..", "dist", "cli.mjs"), ...process.argv.slice(2)],
    { stdio, env },
  );
  if (result.error) {
    process.stderr.write(`mate: failed to launch bun: ${result.error.message}\n`);
    process.exitCode = 1;
    return;
  }
  if (result.signal) {
    process.exitCode = 128 + (os.constants.signals[result.signal] || 1);
    return;
  }
  process.exitCode = result.status ?? 1;
}

main().catch((error) => {
  process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
  process.exitCode = 1;
});
