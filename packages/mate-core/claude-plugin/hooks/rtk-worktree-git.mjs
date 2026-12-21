#!/usr/bin/env node
import fs from "node:fs";
import path from "node:path";

async function readInput() {
  if (process.stdin.isTTY) return null;
  const chunks = [];
  for await (const chunk of process.stdin) chunks.push(Buffer.from(chunk));
  try {
    return JSON.parse(Buffer.concat(chunks).toString("utf8"));
  } catch {
    return null;
  }
}

function inLinkedWorktree(directory) {
  try {
    let current = fs.realpathSync(directory);
    for (;;) {
      const dotGit = fs.statSync(path.join(current, ".git"), { throwIfNoEntry: false });
      if (dotGit) return dotGit.isFile();
      const parent = path.dirname(current);
      if (parent === current) return false;
      current = parent;
    }
  } catch {
    return false;
  }
}

try {
  const input = await readInput();
  const command = input?.tool_input?.command;
  if (
    typeof input?.cwd === "string" &&
    typeof command === "string" &&
    /\bgit\b/.test(command) &&
    inLinkedWorktree(input.cwd)
  ) {
    await import("./ts-loader.mjs");
    const { buildRtkWorktreeGit } = await import("../../src/hooks/rtk-worktree-git.ts");
    const { stdout } = buildRtkWorktreeGit(input);
    if (stdout) {
      process.stdout.on("error", () => {});
      process.stdout.write(stdout);
    }
  }
} catch {}
process.exitCode = 0;
