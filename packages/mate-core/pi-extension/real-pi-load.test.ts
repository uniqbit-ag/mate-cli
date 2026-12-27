/** @test-requires pi */

import { spawn, spawnSync, type ChildProcessWithoutNullStreams } from "node:child_process";
import fs from "node:fs/promises";
import path from "node:path";

import { afterEach, describe, expect, setDefaultTimeout, test } from "bun:test";

import { createTempDir } from "../../../test/fixtures";
import {
  refreshRuntimeDirectory,
  type RuntimeDirectoryTargets,
} from "../src/lib/runtime-directory-refresh";
import { ARTIFACT_REFUSAL_HEADLINE } from "../src/runtime/artifact-refusal";
import { runtimePiExtensionRoot } from "../src/runtime/runtime-directory";
import { writeCompanionSettings } from "../test/companion-settings";

const REAL_EXTENSION_ROOT = path.resolve(import.meta.dirname);
const SCRIPTED_MODEL = path.resolve(
  import.meta.dirname,
  "../../../test/fixtures/pi-scripted-model.ts",
);
const MATE_CLI_ENTRY = path.resolve(import.meta.dirname, "../../../apps/mate-cli/src/cli.ts");

setDefaultTimeout(60_000);

const piAvailable = spawnSync("pi", ["--version"], { encoding: "utf8" }).status === 0;
const piTest = piAvailable ? test : test.skip;

const tempRoots: string[] = [];

afterEach(async () => {
  await Promise.all(tempRoots.splice(0).map((dir) => fs.rm(dir, { recursive: true, force: true })));
});

async function installedRuntime() {
  const root = await fs.realpath(await createTempDir("pi-load-"));
  tempRoots.push(root);
  const install = path.join(root, "install");
  const home = path.join(root, "home");
  const marker = path.join(root, "marker.txt");
  await fs.mkdir(path.join(install, "pi-extension"), { recursive: true });
  await fs.mkdir(path.join(install, "src"), { recursive: true });
  await fs.writeFile(
    path.join(install, "src", "marker.ts"),
    'import fs from "node:fs";\nexport function stamp(): void {\n  fs.appendFileSync(process.env.MATE_LOAD_MARKER ?? "", "loaded\\n");\n}\n',
  );
  await fs.writeFile(
    path.join(install, "pi-extension", "index.ts"),
    'import { stamp } from "../src/marker";\nexport default function (): void {\n  stamp();\n}\n',
  );
  const folders = ["opencode-plugin", "claude-plugin", "claude-capability-plugins", "wrappers/bin"];
  for (const folder of folders) await fs.mkdir(path.join(install, folder), { recursive: true });
  const cliEntry = path.join(install, "cli.mjs");
  await fs.writeFile(cliEntry, "");
  const targets: RuntimeDirectoryTargets = {
    pluginRoot: path.join(install, "opencode-plugin"),
    claudePluginRoot: path.join(install, "claude-plugin"),
    claudeCapabilityPluginsRoot: path.join(install, "claude-capability-plugins"),
    piExtensionRoot: path.join(install, "pi-extension"),
    wrapperBinPath: path.join(install, "wrappers", "bin"),
    execPath: process.execPath,
    cliEntry,
  };
  await refreshRuntimeDirectory(targets, home);
  return { root, home, marker, entry: path.join(runtimePiExtensionRoot(home), "index.ts") };
}

function runPi(cwd: string, home: string, marker: string, args: string[]) {
  return spawnSync("pi", [...args, "--offline", "--no-session", "-p", "hi"], {
    cwd,
    encoding: "utf8",
    timeout: 45_000,
    env: { ...process.env, HOME: home, MATE_LOAD_MARKER: marker },
  });
}

async function loads(marker: string): Promise<number> {
  const text = await fs.readFile(marker, "utf8").catch(() => "");
  return text.split("\n").filter(Boolean).length;
}

describe("the generated pi extension shim in the real pi", () => {
  piTest("loads through -e and resolves the install's relative imports", async () => {
    const { root, home, marker, entry } = await installedRuntime();

    const run = runPi(root, home, marker, ["-e", entry]);

    expect(`${run.stdout}${run.stderr}`).not.toContain("Cannot find module");
    expect(await loads(marker)).toBe(1);
  });

  piTest("loads behind a repository's .pi/extensions/mate.ts that re-exports it", async () => {
    const { root, home, marker, entry } = await installedRuntime();
    const repo = path.join(root, "repo");
    await fs.mkdir(path.join(repo, ".pi", "extensions"), { recursive: true });
    await fs.writeFile(
      path.join(repo, ".pi", "extensions", "mate.ts"),
      `export { default } from ${JSON.stringify(entry)};\n`,
    );

    const run = runPi(repo, home, marker, ["--approve"]);

    expect(`${run.stdout}${run.stderr}`).not.toContain("Cannot find module");
    expect(await loads(marker)).toBe(1);
  });
});

async function realExtensionRuntime() {
  const root = await fs.realpath(await createTempDir("pi-real-extension-"));
  tempRoots.push(root);
  const home = path.join(root, "home");
  const stubs = path.join(root, "stubs");
  for (const folder of [
    "opencode-plugin",
    "claude-plugin",
    "claude-capability-plugins",
    "wrappers/bin",
  ]) {
    await fs.mkdir(path.join(stubs, folder), { recursive: true });
  }
  const cliEntry = path.join(stubs, "cli.mjs");
  await fs.writeFile(cliEntry, "");
  const targets: RuntimeDirectoryTargets = {
    pluginRoot: path.join(stubs, "opencode-plugin"),
    claudePluginRoot: path.join(stubs, "claude-plugin"),
    claudeCapabilityPluginsRoot: path.join(stubs, "claude-capability-plugins"),
    piExtensionRoot: REAL_EXTENSION_ROOT,
    wrapperBinPath: path.join(stubs, "wrappers", "bin"),
    execPath: process.execPath,
    cliEntry,
  };
  await refreshRuntimeDirectory(targets, home);
  const work = path.join(root, "work");
  await fs.mkdir(work, { recursive: true });
  return { root, home, work, entry: path.join(runtimePiExtensionRoot(home), "index.ts") };
}

function rpcSession(args: string[], cwd: string, extraEnv: Record<string, string>) {
  const clean = Object.fromEntries(
    Object.entries(process.env).filter(([name]) => !name.startsWith("MATE_")),
  );
  const child: ChildProcessWithoutNullStreams = spawn(
    "pi",
    ["--mode", "rpc", "--offline", "--no-session", ...args],
    { cwd, env: { ...clean, ...extraEnv } },
  );
  const notices: string[] = [];
  const responses: Array<Record<string, unknown>> = [];
  const events: Array<Record<string, unknown>> = [];
  let buffered = "";
  child.stdout.on("data", (chunk: Buffer) => {
    buffered += chunk.toString("utf8");
    const lines = buffered.split("\n");
    buffered = lines.pop() ?? "";
    for (const line of lines) {
      try {
        const event = JSON.parse(line) as {
          type?: string;
          method?: string;
          message?: string;
        } & Record<string, unknown>;
        events.push(event);
        if (event.type === "response") responses.push(event);
        if (event.type === "extension_ui_request" && event.method === "notify") {
          notices.push(event.message ?? "");
        }
      } catch {}
    }
  });
  return {
    notices,
    events,
    async settled(count: number): Promise<Array<Record<string, unknown>>> {
      const deadline = Date.now() + 40_000;
      const settledRuns = () => events.filter((event) => event.type === "agent_settled").length;
      while (settledRuns() < count && Date.now() < deadline) {
        await new Promise((resolve) => setTimeout(resolve, 100));
      }
      return events;
    },
    async response(command: string, nth = 1): Promise<Record<string, unknown>> {
      const deadline = Date.now() + 25_000;
      const matching = () => responses.filter((entry) => entry.command === command);
      while (matching().length < nth && Date.now() < deadline) {
        await new Promise((resolve) => setTimeout(resolve, 100));
      }
      return matching()[nth - 1] ?? {};
    },
    send: (command: Record<string, unknown>) => child.stdin.write(`${JSON.stringify(command)}\n`),
    stop: () => child.kill("SIGKILL"),
    async noticeCount(expected: number): Promise<void> {
      const deadline = Date.now() + 25_000;
      while (notices.length < expected && Date.now() < deadline) {
        await new Promise((resolve) => setTimeout(resolve, 100));
      }
    },
  };
}

describe("mate's own extension in the real pi, through the generated shim", () => {
  piTest("loads, and its handlers are live again after a new session", async () => {
    const { home, work, entry } = await realExtensionRuntime();
    const rpc = rpcSession(["-e", entry], work, { HOME: home });
    try {
      await rpc.noticeCount(1);
      expect(rpc.notices).toHaveLength(1);
      expect(rpc.notices[0]).toContain("projection");

      rpc.send({ type: "new_session" });
      await rpc.noticeCount(2);

      expect(rpc.notices).toHaveLength(2);
      expect(rpc.notices[1]).toBe(rpc.notices[0]);
    } finally {
      rpc.stop();
    }
  });

  piTest("a start that failed closed fails closed again after a new session", async () => {
    const { home, work, entry } = await realExtensionRuntime();
    const rpc = rpcSession(["-e", entry], work, {
      HOME: home,
      USERPROFILE: home,
      MATE_ARTIFACT_PATH: work,
      MATE_GUIDANCE_JSON: "{not json",
    });
    try {
      await rpc.noticeCount(1);
      expect(rpc.notices[0]).toContain("mate could not start");

      rpc.send({ type: "new_session" });
      await rpc.noticeCount(2);

      expect(rpc.notices).toHaveLength(2);
      expect(rpc.notices[1]).toContain("mate could not start");
      expect(rpc.notices[1]).toContain("guidance data is not valid JSON");
    } finally {
      rpc.stop();
    }
  });

  piTest("a session switched into another folder is resolved for that folder", async () => {
    const { root, home, work, entry } = await realExtensionRuntime();
    const other = path.join(root, "other-folder");
    await fs.mkdir(other, { recursive: true });
    const sessionFile = path.join(root, "other-session.jsonl");
    await fs.writeFile(
      sessionFile,
      `${JSON.stringify({
        type: "session",
        version: 3,
        id: "00000000-0000-4000-8000-000000000001",
        timestamp: "2026-01-01T00:00:00.000Z",
        cwd: other,
      })}\n`,
    );
    const rpc = rpcSession(["-e", entry], work, { HOME: home });
    try {
      await rpc.noticeCount(1);
      expect(rpc.notices[0]).toContain(work);

      rpc.send({ type: "switch_session", sessionPath: sessionFile });
      await rpc.noticeCount(2);

      expect(rpc.notices).toHaveLength(2);
      expect(rpc.notices[1]).toContain(other);
      expect(rpc.notices[1]).not.toContain(work);
    } finally {
      rpc.stop();
    }
  });

  piTest("behind a repository's .pi/extensions/mate.ts it loads once per session", async () => {
    const { home, work, entry } = await realExtensionRuntime();
    await fs.mkdir(path.join(work, ".pi", "extensions"), { recursive: true });
    await fs.writeFile(
      path.join(work, ".pi", "extensions", "mate.ts"),
      `export { default } from ${JSON.stringify(entry)};\n`,
    );
    const rpc = rpcSession(["-e", entry, "--approve"], work, { HOME: home });
    try {
      await rpc.noticeCount(1);
      await new Promise((resolve) => setTimeout(resolve, 1500));
      expect(rpc.notices).toHaveLength(1);

      rpc.send({ type: "new_session" });
      await rpc.noticeCount(2);
      await new Promise((resolve) => setTimeout(resolve, 1500));

      expect(rpc.notices).toHaveLength(2);
    } finally {
      rpc.stop();
    }
  });
});

describe("pi's shells in a session switched to another folder", () => {
  const output = (response: Record<string, unknown>): string =>
    String((response.data as { output?: string } | undefined)?.output ?? "");

  piTest("do not see the previous companion's variables or wrapper directory", async () => {
    const { root, home, work, entry } = await realExtensionRuntime();
    const repo = path.join(root, "repo-a");
    const companion = path.join(root, "companion");
    const wrapper = path.join(root, "wrap", "bin");
    const other = path.join(root, "other-folder");
    for (const folder of [repo, companion, wrapper, other]) {
      await fs.mkdir(folder, { recursive: true });
    }
    await writeCompanionSettings(companion);
    const sessionFile = path.join(root, "other-session.jsonl");
    await fs.writeFile(
      sessionFile,
      `${JSON.stringify({
        type: "session",
        version: 3,
        id: "00000000-0000-4000-8000-000000000002",
        timestamp: "2026-01-01T00:00:00.000Z",
        cwd: other,
      })}\n`,
    );
    const { buildOpenCodeGuidance } = await import("../src/runtime/companion-guidance");
    const rpc = rpcSession(["-e", entry], repo, {
      HOME: home,
      USERPROFILE: home,
      MATE_ARTIFACT_PATH: companion,
      MATE_REPO_PATH: repo,
      MATE_REPO_ID: "acme",
      MATE_WRAPPER_BIN_PATH: wrapper,
      MATE_POLICY_JSON: "{}",
      MATE_OPENSPEC_ENABLED: "1",
      MATE_GUIDANCE_JSON: JSON.stringify(buildOpenCodeGuidance([])),
      PATH: `${wrapper}${path.delimiter}${process.env.PATH ?? ""}`,
    });
    const probe =
      'echo "ART=$MATE_ARTIFACT_PATH REPO=$MATE_REPO_PATH OPENSPEC=$MATE_OPENSPEC_ENABLED GJ=[$MATE_GUIDANCE_JSON]"; echo "$PATH" | tr : "\\n" | grep -c "/wrap/bin"';
    try {
      rpc.send({ type: "get_state" });
      await rpc.response("get_state");
      rpc.send({ type: "bash", command: probe });
      const before = output(await rpc.response("bash", 1));
      expect(before).toContain(`ART=${companion}`);
      expect(before).toContain("OPENSPEC=1");
      expect(before).toMatch(/\n1\s*$/);

      rpc.send({ type: "switch_session", sessionPath: sessionFile });
      await rpc.noticeCount(1);
      expect(rpc.notices[0]).toContain(other);
      rpc.send({ type: "bash", command: probe });
      const after = output(await rpc.response("bash", 2));

      expect(after).toContain("ART= REPO= OPENSPEC= GJ=[]");
      expect(after).toMatch(/\n0\s*$/);
    } finally {
      rpc.stop();
    }
  });
});

type ScriptedReply = { tool: string; input: Record<string, unknown> } | { text: string };

function bashOutputs(events: Array<Record<string, unknown>>): string[] {
  return events
    .filter((event) => event.type === "tool_execution_end" && event.toolName === "bash")
    .map((event) => {
      const content = (event.result as { content?: Array<{ text?: string }> }).content ?? [];
      return content.map((block) => block.text ?? "").join("");
    });
}

async function scriptedMateSession(replies: ScriptedReply[]) {
  const { root, home, work, entry } = await realExtensionRuntime();
  const companion = path.join(root, "companion");
  const wrapper = path.join(root, "wrap", "bin");
  const repo = path.join(root, "acme-app");
  for (const folder of [
    path.join(companion, "openspec", "changes", "acme-change", "specs"),
    wrapper,
    repo,
  ]) {
    await fs.mkdir(folder, { recursive: true });
  }
  await writeCompanionSettings(companion);
  const script = path.join(root, "script.json");
  await fs.writeFile(script, JSON.stringify(replies));
  const shim = path.join(wrapper, "mate");
  await fs.writeFile(
    shim,
    `#!/bin/sh\nexec ${JSON.stringify(process.execPath)} ${JSON.stringify(MATE_CLI_ENTRY)} "$@"\n`,
    { mode: 0o755 },
  );
  const { buildOpenCodeGuidance } = await import("../src/runtime/companion-guidance");
  const rpc = rpcSession(["-e", entry, "-e", SCRIPTED_MODEL, "--model", "scripted/script"], repo, {
    HOME: home,
    USERPROFILE: home,
    MATE_ARTIFACT_PATH: companion,
    MATE_REPO_PATH: repo,
    MATE_REPO_ID: "acme",
    MATE_WRAPPER_BIN_PATH: wrapper,
    MATE_POLICY_JSON: "{}",
    MATE_GUIDANCE_JSON: JSON.stringify(buildOpenCodeGuidance([])),
    MATE_SCRIPTED_MODEL: script,
  });
  return { rpc, home, work, repo };
}

describe("the scripted model in the real pi", () => {
  piTest("makes a bash tool call, then answers in text", async () => {
    const { rpc } = await scriptedMateSession([
      { tool: "bash", input: { command: "echo hello" } },
      { text: "all done" },
    ]);
    try {
      rpc.send({ type: "prompt", message: "go" });
      const events = await rpc.settled(1);

      expect(bashOutputs(events)).toEqual(["hello\n"]);
      const last = events.filter((event) => event.type === "message_end").at(-1);
      expect(JSON.stringify(last)).toContain("all done");
    } finally {
      rpc.stop();
    }
  });
});

describe("the artifact guard in a managed pi session", () => {
  piTest("refuses a design.md write into the working repository", async () => {
    const { rpc, repo } = await scriptedMateSession([
      { tool: "write", input: { path: "notes/design.md", content: "# design" } },
      { text: "done" },
    ]);
    try {
      rpc.send({ type: "prompt", message: "go" });
      const events = await rpc.settled(1);

      const writes = events.filter(
        (event) => event.type === "tool_execution_end" && event.toolName === "write",
      );
      expect(JSON.stringify(writes)).toContain(ARTIFACT_REFUSAL_HEADLINE);
      await expect(fs.access(path.join(repo, "notes", "design.md"))).rejects.toThrow();
    } finally {
      rpc.stop();
    }
  });
});

describe("a managed pi session names its runtime and session to mate", () => {
  piTest("shows pi as the runtime and a session id in the bash tool", async () => {
    const { rpc } = await scriptedMateSession([
      { tool: "bash", input: { command: 'echo "runtime=$MATE_AGENT_RUNTIME id=$PI_SESSION_ID"' } },
      { text: "done" },
    ]);
    try {
      rpc.send({ type: "prompt", message: "go" });
      const events = await rpc.settled(1);

      const [output] = bashOutputs(events);
      expect(output).toMatch(/^runtime=pi id=\S+\n$/);
    } finally {
      rpc.stop();
    }
  });

  piTest("records `mate workflow done` under the pi session id", async () => {
    const command = `${JSON.stringify(process.execPath)} ${JSON.stringify(MATE_CLI_ENTRY)} workflow done mate-explore-change acme-change --json; echo "id=$PI_SESSION_ID"`;
    const { rpc, home } = await scriptedMateSession([
      { tool: "bash", input: { command } },
      { text: "done" },
    ]);
    try {
      rpc.send({ type: "prompt", message: "go" });
      const events = await rpc.settled(1);

      const [output] = bashOutputs(events);
      const id = /id=(\S+)/.exec(output ?? "")?.[1] ?? "";
      expect(id).not.toBe("");
      const file = path.join(
        home,
        ".mate",
        "turn-hooks",
        `${id.replace(/[^A-Za-z0-9_-]/g, "_")}.json`,
      );
      const notes = (await fs.readFile(file, "utf8"))
        .trim()
        .split("\n")
        .map((line) => JSON.parse(line));
      expect(notes).toContainEqual({
        recorded: [{ skill: "mate-explore-change", change: "acme-change" }],
      });
    } finally {
      rpc.stop();
    }
  });
});

describe("the hand-off check in a managed pi session", () => {
  const assistantTexts = (events: Array<Record<string, unknown>>): string[] =>
    events
      .filter((event) => event.type === "message_end")
      .map((event) => event.message as { role?: string; content?: unknown })
      .filter((message) => message.role === "assistant")
      .map((message) =>
        (Array.isArray(message.content) ? message.content : [])
          .map((part: { type?: string; text?: string }) => (part.type === "text" ? part.text : ""))
          .join(""),
      )
      .filter(Boolean);

  const handoffMessages = (events: Array<Record<string, unknown>>) =>
    events.filter(
      (event) =>
        event.type === "entry_appended" &&
        (event.entry as { customType?: string } | undefined)?.customType === "mate-handoff-check",
    );

  piTest(
    "continues a reported step without a `## Next steps` section once, then settles",
    async () => {
      const done = `${JSON.stringify(process.execPath)} ${JSON.stringify(MATE_CLI_ENTRY)} workflow done mate-explore-change acme-change --json`;
      const { rpc } = await scriptedMateSession([
        { tool: "bash", input: { command: done } },
        { text: "Explored the change." },
        {
          text: "Explored the change.\n\n## Next steps\n1. /skill:mate-propose-change acme-change",
        },
      ]);
      try {
        rpc.send({ type: "prompt", message: "/skill:mate-explore-change acme-change" });
        const events = await rpc.settled(1);
        await new Promise((resolve) => setTimeout(resolve, 1500));

        expect(assistantTexts(rpc.events)).toHaveLength(2);
        expect(assistantTexts(rpc.events)[1]).toContain("## Next steps");
        expect(handoffMessages(rpc.events)).toHaveLength(1);
        expect(JSON.stringify(handoffMessages(rpc.events)[0])).toContain(
          "mate-propose-change acme-change",
        );
        expect(rpc.events.filter((event) => event.type === "agent_settled")).toHaveLength(1);
        expect(rpc.notices.filter((notice) => notice.startsWith("Mate hand-off"))).toEqual([]);
        expect(events.length).toBeGreaterThan(0);
      } finally {
        rpc.stop();
      }
    },
  );

  piTest(
    "shows the hand-off as a notice when the second reply still lacks the section",
    async () => {
      const done = `${JSON.stringify(process.execPath)} ${JSON.stringify(MATE_CLI_ENTRY)} workflow done mate-explore-change acme-change --json`;
      const { rpc } = await scriptedMateSession([
        { tool: "bash", input: { command: done } },
        { text: "Explored the change." },
        { text: "Still no section." },
      ]);
      try {
        rpc.send({ type: "prompt", message: "/skill:mate-explore-change acme-change" });
        await rpc.settled(1);
        await rpc.noticeCount(1);
        await new Promise((resolve) => setTimeout(resolve, 1500));

        expect(assistantTexts(rpc.events)).toHaveLength(2);
        expect(handoffMessages(rpc.events)).toHaveLength(1);
        expect(rpc.notices).toHaveLength(1);
        expect(rpc.notices[0]).toStartWith("Mate hand-off:");
        expect(rpc.notices[0]).toContain("mate-propose-change acme-change");
      } finally {
        rpc.stop();
      }
    },
  );
});
