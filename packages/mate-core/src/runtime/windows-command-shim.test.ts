import fs from "node:fs";
import path from "node:path";

import { describe, expect, test } from "bun:test";

import { createTempDir } from "../../../../test/fixtures";

import { commandInvocation } from "../lib/command-invocation";
import { executableInvocation } from "./session-prepare-runner";
import { npmShimTarget, type ShimReader } from "./windows-command-shim";

const NODE_SCRIPT_SHIM = [
  "@ECHO off",
  "GOTO start",
  ":find_dp0",
  "SET dp0=%~dp0",
  "EXIT /b",
  ":start",
  "SETLOCAL",
  "CALL :find_dp0",
  "",
  'IF EXIST "%dp0%\\node.exe" (',
  '  SET "_prog=%dp0%\\node.exe"',
  ") ELSE (",
  '  SET "_prog=node"',
  "  SET PATHEXT=%PATHEXT:;.JS;=;%",
  ")",
  "",
  'endLocal & goto #_undefined_# 2>NUL || title %COMSPEC% & "%_prog%"  "%dp0%\\node_modules\\acme-agent\\bin\\acme.js" %*',
  "",
].join("\r\n");

const EXECUTABLE_SHIM = [
  "@ECHO off",
  "GOTO start",
  ":find_dp0",
  "SET dp0=%~dp0",
  "EXIT /b",
  ":start",
  "SETLOCAL",
  "CALL :find_dp0",
  '"%dp0%\\node_modules\\acme-agent\\bin\\acme.exe"   %*',
  "",
].join("\r\n");

const SHIM = "C:\\Users\\acme\\AppData\\Roaming\\npm\\acme.cmd";
const FOLDER = "C:\\Users\\acme\\AppData\\Roaming\\npm";

function reader(text: string, existing: string[] = []): ShimReader {
  return { readFile: () => text, exists: (file) => existing.includes(file) };
}

describe("npmShimTarget", () => {
  test("a script shim runs the script with node from PATH", () => {
    expect(npmShimTarget(SHIM, reader(NODE_SCRIPT_SHIM))).toEqual({
      command: "node",
      args: [`${FOLDER}\\node_modules\\acme-agent\\bin\\acme.js`],
    });
  });

  test("a script shim prefers the node beside it", () => {
    const beside = `${FOLDER}\\node.exe`;
    expect(npmShimTarget(SHIM, reader(NODE_SCRIPT_SHIM, [beside]))?.command).toBe(beside);
  });

  test("an executable shim runs the executable", () => {
    expect(npmShimTarget(SHIM, reader(EXECUTABLE_SHIM))).toEqual({
      command: `${FOLDER}\\node_modules\\acme-agent\\bin\\acme.exe`,
      args: [],
    });
  });

  test("any other batch file is no shim", () => {
    expect(npmShimTarget(SHIM, reader('@echo off\r\n"C:\\Tools\\acme.exe" %*\r\n'))).toBeNull();
    expect(npmShimTarget(SHIM, reader("@echo off\r\necho acme\r\n"))).toBeNull();
    const missing: ShimReader = {
      readFile: () => {
        throw new Error("missing");
      },
      exists: () => false,
    };
    expect(npmShimTarget(SHIM, missing)).toBeNull();
  });
});

describe("starting an npm command shim on Windows", () => {
  const prompt = 'Acme rules:\n- keep 100% of "acme"!\n';
  const shimTarget = (shim: string) => npmShimTarget(shim, reader(NODE_SCRIPT_SHIM));

  test("passes any argument, through no cmd.exe", () => {
    expect(
      executableInvocation(SHIM, ["--append-system-prompt", prompt], "win32", shimTarget),
    ).toEqual({
      command: "node",
      args: [`${FOLDER}\\node_modules\\acme-agent\\bin\\acme.js`, "--append-system-prompt", prompt],
      verbatim: false,
    });
  });

  test("a command is found through PATHEXT before it is started", async () => {
    const folder = await createTempDir("acme-npm-");
    try {
      fs.writeFileSync(path.join(folder, "acme.cmd"), NODE_SCRIPT_SHIM);
      const invocation = commandInvocation("acme", [prompt], folder, "win32", (shim) =>
        npmShimTarget(shim, reader(NODE_SCRIPT_SHIM)),
      );
      expect(invocation).toEqual({
        command: "node",
        args: [`${folder}\\node_modules\\acme-agent\\bin\\acme.js`, prompt],
        verbatim: false,
      });
    } finally {
      fs.rmSync(folder, { recursive: true, force: true });
    }
  });

  test("outside Windows the command runs as named", () => {
    expect(commandInvocation("acme", [prompt], "/usr/bin", "darwin")).toEqual({
      command: "acme",
      args: [prompt],
      verbatim: false,
    });
  });
});
