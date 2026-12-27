import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import {
  CREDENTIAL_NAMES,
  companionReadGuard,
  createHostSandbox,
  bunCommand,
  folderLinkType,
  inheritedEnv,
  loopbackBridge,
  nativeBridgeCommand,
  openCodeToolsOff,
  systemClaude,
  userSettingsOnly,
  nativePermissionPaths,
  type HostSandbox,
} from "./host-sandbox";

async function harnessFile(pkg: string, file: string): Promise<string> {
  const entry = Bun.resolveSync(pkg, import.meta.dir);
  return fs.readFile(path.join(path.dirname(entry), "..", file), "utf8");
}

async function claudeBootstrapCommands(): Promise<string[]> {
  const source = await harnessFile("@ai-sdk/harness-claude-code", "dist/index.js");
  const list = /commands:\s*\[([^\]]*)\]/.exec(source)?.[1] ?? "";
  const commands = [...list.matchAll(/command:\s*"((?:[^"\\]|\\.)*)"/g)].map(
    ([, command]) => JSON.parse(`"${command}"`) as string,
  );
  expect(commands).toHaveLength(2);
  return commands;
}

let root: string;
let companion: string;
let cache: string;
let sandbox: HostSandbox | null = null;

beforeEach(async () => {
  root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "mate-host-sandbox-")));
  companion = path.join(root, "acme");
  cache = path.join(root, "cache");
  await fs.mkdir(companion);
  await fs.writeFile(path.join(companion, "AGENTS.md"), "# Acme\n");
});

afterEach(async () => {
  await sandbox?.stop();
  sandbox = null;
  await fs.rm(root, { recursive: true, force: true });
});

async function open(env: NodeJS.ProcessEnv = { PATH: process.env.PATH }): Promise<HostSandbox> {
  sandbox = await createHostSandbox({ workDir: companion, bootstrapCache: cache, env });
  return sandbox;
}

/** Git Bash numbers its processes itself; Windows knows them by `winpid`, new once the program replaced the fork. */
const CHILD_PID = process.platform === "win32" ? "sleep 1; cat /proc/$!/winpid" : "echo $!";

describe("bunCommand", () => {
  test("runs the bootstrap's package installs and Node scripts with Bun", () => {
    expect(bunCommand("pnpm install --frozen-lockfile --store-dir .pnpm-store")).toBe(
      "bun install --frozen-lockfile",
    );
    expect(
      bunCommand("pnpm install --frozen-lockfile --store-dir .pnpm-store", { omitOptional: true }),
    ).toBe("bun install --frozen-lockfile --omit optional");
    expect(bunCommand("node '/x/bridge.mjs' --workdir '/w'")).toBe(
      "bun '/x/bridge.mjs' --workdir '/w'",
    );
    expect(bunCommand("./node_modules/.bin/claude --version")).toBe(
      "./node_modules/.bin/claude --version",
    );
  });

  test("rewrites the harness's real bootstrap install", async () => {
    const [install] = await claudeBootstrapCommands();
    expect(bunCommand(install!, { omitOptional: true })).toBe(
      "bun install --frozen-lockfile --omit optional",
    );
  });

  test("leaves an install that names packages or chains commands as it is", () => {
    for (const command of [
      "pnpm install @anthropic-ai/claude-code@1.2",
      "npm install --prefix /x && node setup.mjs",
      "yarn install; echo done",
      "npm install --prefix /x",
      "pnpm install --dir acme",
      "pnpm install --no-frozen-lockfile",
    ]) {
      expect(bunCommand(command)).toBe(command);
    }
  });
});

describe("nativeBridgeCommand", () => {
  test("on Windows spells each quoted Git Bash drive path as Windows does", () => {
    const command =
      "node '/c/Users/acme/.ai-sdk-harness/.harness-bootstrap/claude-code/bridge.mjs' --workdir 'C:\\acme\\companion' --bridge-state-dir '/d/acme'\\''s/bridge' --skills-dir '/c'";
    expect(nativeBridgeCommand(command, "win32")).toBe(
      "node 'C:\\Users\\acme\\.ai-sdk-harness\\.harness-bootstrap\\claude-code\\bridge.mjs' --workdir 'C:\\acme\\companion' --bridge-state-dir 'D:\\acme'\\''s\\bridge' --skills-dir 'C:\\'",
    );
  });

  test("leaves other paths, and every path elsewhere, as written", () => {
    const command = "node '/tmp/acme/bridge.mjs' --workdir '/c/acme' --bridge-state-dir '/cc/acme'";
    expect(nativeBridgeCommand(command, "darwin")).toBe(command);
    expect(nativeBridgeCommand(command, "linux")).toBe(command);
    expect(nativeBridgeCommand(command, "win32")).toBe(
      "node '/tmp/acme/bridge.mjs' --workdir 'C:\\acme' --bridge-state-dir '/cc/acme'",
    );
  });
});

describe("inheritedEnv", () => {
  test("on Windows gives the chat's home as USERPROFILE too and drops names in any case", () => {
    const env = {
      Path: "C:\\acme\\bin",
      UserProfile: "C:\\Users\\acme",
      Home: "C:\\Users\\acme",
      anthropic_api_key: "sk-acme",
      Claude_Config_Dir: "C:\\Users\\acme\\.claude",
      opencode_config: "C:\\acme.json",
    };
    expect(inheritedEnv(env, "C:\\Temp\\chat", "win32")).toEqual({
      Path: "C:\\acme\\bin",
      HOME: "C:\\Temp\\chat",
      USERPROFILE: "C:\\Temp\\chat",
    });
  });

  test("elsewhere names are exact and HOME alone is the chat's", () => {
    const env = { PATH: "/usr/bin", USERPROFILE: "/acme", anthropic_api_key: "acme" };
    expect(inheritedEnv(env, "/tmp/chat", "linux")).toEqual({
      PATH: "/usr/bin",
      anthropic_api_key: "acme",
      HOME: "/tmp/chat",
    });
  });
});

test("folderLinkType links a folder by a junction on Windows, which needs no administrator", () => {
  expect(folderLinkType("win32")).toBe("junction");
  expect(folderLinkType("darwin")).toBe("dir");
  expect(folderLinkType("linux")).toBe("dir");
});

test("loopbackBridge binds the bridge to loopback", () => {
  expect(loopbackBridge('new WebSocketServer({ port, host: "0.0.0.0" })')).toBe(
    'new WebSocketServer({ port, host: "127.0.0.1" })',
  );
});

test("CREDENTIAL_NAMES holds every credential either pinned harness reads", async () => {
  const listed = (source: string, name: string) => {
    const block = new RegExp(`${name} = \\[([^\\]]*)\\]`).exec(source)?.[1] ?? "";
    return [...block.matchAll(/'([A-Z0-9_]+)'/g)].map((match) => match[1]!);
  };
  const openCode = await harnessFile("@ai-sdk/harness-opencode", "src/opencode-auth.ts");
  const claudeCode = await harnessFile("@ai-sdk/harness-claude-code", "src/claude-code-auth.ts");
  const names = [
    ...listed(openCode, "OPENCODE_CREDENTIAL_ENVIRONMENT_VARIABLES"),
    ...listed(claudeCode, "CLAUDE_CODE_CREDENTIAL_ENVIRONMENT_VARIABLES"),
    /OPENCODE_SUBSCRIPTION_ACCESS_TOKEN_ENVIRONMENT_VARIABLE =\s*'([A-Z_]+)'/.exec(openCode)![1]!,
  ];
  expect(names.length).toBeGreaterThan(10);
  expect(names.filter((name) => !CREDENTIAL_NAMES.has(name))).toEqual([]);
});

describe("openCodeToolsOff", () => {
  test("denies fetching, web search, subagents and todos in the pinned OpenCode bridge, which still parses", async () => {
    const bridge = await harnessFile("@ai-sdk/harness-opencode", "dist/bridge/index.mjs");
    expect(loopbackBridge(bridge)).not.toBe(bridge);
    const guarded = openCodeToolsOff(loopbackBridge(bridge));
    expect(guarded).not.toContain('webfetch: "ask"');
    expect(guarded).not.toContain('task: "ask"');
    for (const tool of ["webfetch", "websearch", "codesearch", "todowrite", "task"]) {
      expect(guarded).toContain(`${tool}: "deny"`);
    }
    expect(openCodeToolsOff(guarded)).toBe(guarded);
    expect(() => new Bun.Transpiler({ loader: "js" }).transformSync(guarded)).not.toThrow();
  });
});

type ReadHook = (input: { tool_name: string; tool_input: Record<string, unknown> }) => Promise<{
  hookSpecificOutput?: { permissionDecision: string };
}>;

type BridgeProcess = { platform: NodeJS.Platform; env: NodeJS.ProcessEnv };

function readGuard(workdir: string, bridge: BridgeProcess = process): ReadHook {
  const source = companionReadGuard(
    'const hooks = { PreToolUse: [{ matcher: "AskUserQuestion", hooks: [] }] };',
  );
  const hooks = new Function("workdir", "process", `${source}\nreturn hooks;`)(workdir, bridge) as {
    PreToolUse: { matcher: string; hooks: ReadHook[] }[];
  };
  expect(hooks.PreToolUse.map((entry) => entry.matcher)).toEqual([
    "Read|Grep|Glob|NotebookRead|LS",
    "AskUserQuestion",
  ]);
  return hooks.PreToolUse[0]!.hooks[0]!;
}

describe("companionReadGuard", () => {
  test("denies reads that leave the companion, links followed, and allows the rest", async () => {
    await fs.writeFile(path.join(root, "secret.txt"), "acme-secret");
    await fs.mkdir(path.join(companion, "docs"));
    let hook = readGuard(companion);
    const denied = async (tool_name: string, tool_input: Record<string, unknown>) =>
      (await hook({ tool_name, tool_input })).hookSpecificOutput?.permissionDecision === "deny";

    expect(await denied("Read", { file_path: "AGENTS.md" })).toBe(false);
    expect(await denied("Read", { file_path: path.join(companion, "missing", "x.md") })).toBe(
      false,
    );
    expect(await denied("Grep", { pattern: "acme" })).toBe(false);
    expect(await denied("Glob", { pattern: "openspec/**/*.md" })).toBe(false);
    await fs.symlink(path.join(root, "secret.txt"), path.join(companion, "linked.txt"));
    expect(await denied("Grep", { pattern: "acme" })).toBe(false);
    hook = readGuard(companion);
    expect(await denied("Grep", { pattern: "acme" })).toBe(true);
    expect(await denied("Glob", { pattern: "**/*.txt" })).toBe(true);
    expect(await denied("Grep", { pattern: "acme", path: "docs" })).toBe(false);
    expect(await denied("Read", { file_path: path.join(root, "secret.txt") })).toBe(true);
    expect(await denied("Read", { file_path: "../secret.txt" })).toBe(true);
    expect(await denied("Read", { file_path: "linked.txt" })).toBe(true);
    // The kernel follows the link before "..": this is the outside folder's sibling.
    await fs.mkdir(path.join(root, "outside", "inner"), { recursive: true });
    await fs.symlink(path.join(root, "outside", "inner"), path.join(companion, "l"));
    expect(await denied("Read", { file_path: "l/../secret.txt" })).toBe(true);
    expect(await denied("Read", { file_path: `${companion}/l/../x` })).toBe(true);
    expect(await denied("Grep", { pattern: "acme", path: root })).toBe(true);
    expect(await denied("Grep", { pattern: "acme", glob: "../**" })).toBe(true);
    expect(await denied("Glob", { pattern: "/etc/**" })).toBe(true);
    expect(await denied("Glob", { pattern: "~/.ssh/*" })).toBe(true);
    // Claude Code expands a leading "~" to HOME.
    await fs.mkdir(path.join(companion, "~"));
    expect(await denied("Read", { file_path: "~/.ssh/id_acme" })).toBe(true);
    expect(await denied("Grep", { pattern: "acme", path: "~" })).toBe(true);
  });

  test("allows the turn's skills and absolute globs inside the companion", async () => {
    const home = path.join(root, "home");
    const skill = path.join(home, ".claude", "skills", "acme-skill");
    await fs.mkdir(path.join(skill, "references"), { recursive: true });
    await fs.writeFile(path.join(skill, "references", "format.md"), "# Format\n");
    const hook = readGuard(companion, {
      platform: process.platform,
      env: { HOME: home, USERPROFILE: home },
    });
    const denied = async (tool_name: string, tool_input: Record<string, unknown>) =>
      (await hook({ tool_name, tool_input })).hookSpecificOutput?.permissionDecision === "deny";
    expect(await denied("Read", { file_path: path.join(skill, "references", "format.md") })).toBe(
      false,
    );
    expect(await denied("Glob", { pattern: "**/*.md", path: skill })).toBe(false);
    expect(await denied("Read", { file_path: path.join(home, ".claude", "settings.json") })).toBe(
      true,
    );
    expect(await denied("Glob", { pattern: path.join(companion, "**", "*.md") })).toBe(false);
    expect(await denied("Glob", { pattern: path.join(companion, "{a,b}", "*.md") })).toBe(false);
    expect(await denied("Glob", { pattern: path.join(root, "**", "*.md") })).toBe(true);
    expect(await denied("Glob", { pattern: path.join(companion, "..", "*.md") })).toBe(true);
    await fs.mkdir(path.join(companion, "docs"));
    await fs.mkdir(path.join(companion, "other"));
    await fs.symlink(root, path.join(companion, "docs", "out"));
    const fresh = readGuard(companion);
    const pattern = path.join(companion, "docs", "**", "*.md");
    const answer = await fresh({ tool_name: "Glob", tool_input: { pattern, path: "other" } });
    expect(answer.hookSpecificOutput?.permissionDecision).toBe("deny");
  });

  test("on Windows finds the turn's skills under USERPROFILE, where Claude Code looks", async () => {
    const [profile, home] = [path.join(root, "profile"), path.join(root, "home")];
    for (const dir of [profile, home]) {
      await fs.mkdir(path.join(dir, ".claude", "skills", "acme-skill"), { recursive: true });
    }
    const skillFile = (dir: string) =>
      path.join(dir, ".claude", "skills", "acme-skill", "SKILL.md");
    const deniedOn = async (platform: NodeJS.Platform, file: string) =>
      (
        await readGuard(companion, { platform, env: { HOME: home, USERPROFILE: profile } })({
          tool_name: "Read",
          tool_input: { file_path: file },
        })
      ).hookSpecificOutput?.permissionDecision === "deny";
    expect(await deniedOn("win32", skillFile(profile))).toBe(false);
    expect(await deniedOn("win32", skillFile(home))).toBe(true);
    expect(await deniedOn("linux", skillFile(home))).toBe(false);
    expect(await deniedOn("linux", skillFile(profile))).toBe(true);
  });

  test("on Windows compares paths without letter case, as Windows does", async () => {
    const workdir = path.join(companion, "Docs");
    const target = path.join(companion, "DOCS", "Guide.md");
    const deniedOn = async (platform: NodeJS.Platform) =>
      (
        await readGuard(workdir, { platform, env: {} })({
          tool_name: "Read",
          tool_input: { file_path: target },
        })
      ).hookSpecificOutput?.permissionDecision === "deny";
    expect(await deniedOn("win32")).toBe(false);
    expect(await deniedOn("linux")).toBe(true);
    const outside = readGuard(workdir, { platform: "win32", env: {} });
    const answer = await outside({
      tool_name: "Read",
      tool_input: { file_path: path.join(companion, "DOCS-other", "x.md") },
    });
    expect(answer.hookSpecificOutput?.permissionDecision).toBe("deny");
  });

  test("denies globs whose braces or wildcards reach above the companion", async () => {
    const hook = readGuard(companion);
    const denied = async (tool_name: string, tool_input: Record<string, unknown>) =>
      (await hook({ tool_name, tool_input })).hookSpecificOutput?.permissionDecision === "deny";

    for (const pattern of [
      "{..,.}/**/*",
      ".{.,}/secret.txt",
      "{/etc,acme}/**",
      "{~,x}/.ssh/*",
      ".?/*",
      "[.][.]/*",
    ]) {
      expect(await denied("Glob", { pattern })).toBe(true);
    }
    expect(await denied("Grep", { pattern: "acme", glob: "{..,x}/**" })).toBe(true);
    for (const pattern of ["**/*.{md,ts}", "*.*", ".github/*", "openspec/{specs,changes}/**"]) {
      expect(await denied("Glob", { pattern })).toBe(false);
    }
  });

  test("replaces the guard of a bridge installed before the current one", () => {
    const legacy = [
      "const hooks = { PreToolUse: [/* mate-studio-chat: reads stay in the companion */ {",
      '  matcher: "Read|Grep|Glob|NotebookRead|LS",',
      "  hooks: [async (hookInput) => {",
      "    return {};",
      "  }],",
      '}, { matcher: "AskUserQuestion", hooks: [] }] };',
    ].join("\n");
    const guarded = companionReadGuard(legacy);
    expect(guarded).not.toContain("reads stay in the companion */");
    expect(guarded.match(/matcher: "Read\|Grep/g)).toHaveLength(1);
    expect(guarded).toContain('{ matcher: "AskUserQuestion", hooks: [] }] };');
    expect(() => new Bun.Transpiler({ loader: "js" }).transformSync(guarded)).not.toThrow();
    for (const older of [", v2 */", ", v3 */"]) {
      const legacyGuarded = companionReadGuard(guarded).replace(", v4 */", older);
      const again = companionReadGuard(legacyGuarded);
      expect(again).not.toContain(older);
      expect(again).toContain(", v4 */");
      expect(again.match(/matcher: "Read\|Grep/g)).toHaveLength(1);
      expect(again).toContain('{ matcher: "AskUserQuestion", hooks: [] }] };');
    }
  });

  test("fits the pinned harness bridge, which still parses", async () => {
    const entry = Bun.resolveSync("@ai-sdk/harness-claude-code", import.meta.dir);
    const bridge = await fs.readFile(path.join(path.dirname(entry), "bridge", "index.mjs"), "utf8");
    const guarded = companionReadGuard(userSettingsOnly(bridge));
    expect(guarded).not.toBe(companionReadGuard(bridge));
    expect(guarded).toContain('settingSources: ["user"]');
    expect(guarded.match(/PreToolUse:\s*\[/g)).toHaveLength(1);
    expect(guarded).toContain(
      "PreToolUse: [/* mate-studio-chat: reads stay in the companion, v4 */",
    );
    expect(companionReadGuard(userSettingsOnly(guarded))).toBe(guarded);
    expect(() => new Bun.Transpiler({ loader: "js" }).transformSync(guarded)).not.toThrow();
  });
});

describe("nativePermissionPaths", () => {
  async function trustCheck(patch: (source: string) => string) {
    const entry = Bun.resolveSync("@ai-sdk/harness-claude-code", import.meta.dir);
    const bridge = await fs.readFile(path.join(path.dirname(entry), "bridge", "index.mjs"), "utf8");
    const region = /\/\/#region src\/bridge\/permission-paths\.ts\n[\s\S]*?\/\/#endregion/.exec(
      patch(bridge),
    )?.[0];
    expect(region).toBeDefined();
    const trusted = new Function(
      "path",
      "realpath",
      "lstat",
      `${region}\nreturn areFileToolPathsTrusted;`,
    )(
      path.win32,
      async (file: string) => file,
      async () => ({}),
    ) as (options: object) => Promise<boolean>;
    return (file: string) =>
      trusted({
        workDir: "C:\\acme\\companion",
        cwd: "C:\\acme\\companion",
        paths: [file],
        access: "read",
        readableSkillRoots: [],
      });
  }

  test("trusts a Windows path inside the companion, and no other", async () => {
    const trusted = await trustCheck(nativePermissionPaths);

    expect(await trusted("C:\\acme\\companion\\AGENTS.md")).toBe(true);
    expect(await trusted("AGENTS.md")).toBe(true);
    expect(await trusted("C:\\acme\\other\\AGENTS.md")).toBe(false);
    expect(await trusted("C:\\acme\\companion\\..\\other")).toBe(false);
    expect(await trusted("D:\\acme\\companion\\AGENTS.md")).toBe(false);
    expect(await trusted("~\\AGENTS.md")).toBe(false);
  });

  test("the pinned bridge alone trusts no Windows path", async () => {
    const trusted = await trustCheck((source) => source);

    expect(await trusted("C:\\acme\\companion\\AGENTS.md")).toBe(false);
  });

  test("patches the pinned bridge once, which still parses", async () => {
    const entry = Bun.resolveSync("@ai-sdk/harness-claude-code", import.meta.dir);
    const bridge = await fs.readFile(path.join(path.dirname(entry), "bridge", "index.mjs"), "utf8");
    const patched = nativePermissionPaths(bridge);

    expect(patched).toContain("/* mate-studio-chat: native permission paths */");
    expect(nativePermissionPaths(patched)).toBe(patched);
    expect(() => new Bun.Transpiler({ loader: "js" }).transformSync(patched)).not.toThrow();
  });
});

describe("systemClaude", () => {
  test("points the pinned bridge's query options at the system claude, once", async () => {
    const entry = Bun.resolveSync("@ai-sdk/harness-claude-code", import.meta.dir);
    const bridge = await fs.readFile(path.join(path.dirname(entry), "bridge", "index.mjs"), "utf8");
    const guarded = systemClaude(
      companionReadGuard(userSettingsOnly(bridge)),
      "/opt/acme/bin/claude",
    );
    expect(guarded).toContain("/* mate-studio-chat: system claude */");
    expect(guarded.split('pathToClaudeCodeExecutable: "/opt/acme/bin/claude"')).toHaveLength(2);
    const options =
      /const queryArgs = \{\s*prompt:[^\n]*\n\s*options: \{([\s\S]*?)\n\t\t\}\n\t\};/.exec(
        guarded,
      )?.[1];
    expect(options).toContain("pathToClaudeCodeExecutable");
    expect(guarded).toContain("claudeSdk.query(queryArgs)");
    expect(() => new Bun.Transpiler({ loader: "js" }).transformSync(guarded)).not.toThrow();
    const moved = systemClaude(guarded, '/opt/acme "new"/claude');
    expect(moved.match(/pathToClaudeCodeExecutable/g)).toHaveLength(1);
    expect(moved).toContain('pathToClaudeCodeExecutable: "/opt/acme \\"new\\"/claude"');
  });
});

describe("createHostSandbox", () => {
  test("keeps each harness version's install in its own folder", async () => {
    const before = process.env.HOME;
    process.env.HOME = root;
    try {
      const installs = path.join(root, ".mate", "cache", "studio-chat", "harness-bootstrap");
      const install = async (version: string) => {
        const box = await createHostSandbox({
          workDir: companion,
          harnessVersion: version,
          env: { PATH: process.env.PATH },
        });
        try {
          const dir = path.join(box.home, ".ai-sdk-harness", ".harness-bootstrap", "claude-code");
          const existing = await box.readTextFile({ path: path.join(dir, "package.json") });
          if (existing === null) {
            for (const file of ["package.json", "bun.lock"]) {
              await box.writeTextFile({ path: path.join(dir, file), content: version });
            }
          }
        } finally {
          await box.stop();
        }
      };
      for (const version of ["1.0.2", "1.0.1", "1.0.2"]) await install(version);
      expect((await fs.readdir(installs)).toSorted()).toEqual([
        "claude-code@1.0.1",
        "claude-code@1.0.2",
      ]);
      for (const version of ["1.0.1", "1.0.2"]) {
        for (const file of ["package.json", "bun.lock"]) {
          expect(
            await fs.readFile(
              path.join(installs, `claude-code@${version}`, "claude-code", file),
              "utf8",
            ),
          ).toBe(version);
        }
      }
    } finally {
      process.env.HOME = before;
    }
  });

  test("checks the install with the system claude and refuses a bridge it cannot point there", async () => {
    const claude = path.join(root, "acme's bin", "claude");
    await fs.mkdir(path.dirname(claude));
    await fs.writeFile(claude, '#!/bin/sh\necho 2.1.319 "$@"\n', { mode: 0o755 });
    sandbox = await createHostSandbox({
      workDir: companion,
      bootstrapCache: cache,
      claudeExecutable: claude,
      env: { PATH: process.env.PATH },
    });
    const dir = path.join(sandbox.home, ".ai-sdk-harness", ".harness-bootstrap", "claude-code");
    await fs.mkdir(path.join(cache, "claude-code"), { recursive: true });
    const [, check] = await claudeBootstrapCommands();
    const checked = await sandbox.run({ command: check!, workingDirectory: dir });
    expect(checked).toMatchObject({ exitCode: 0, stdout: "2.1.319 --version\n" });
    const bridge = path.join(dir, "bridge.mjs");
    await sandbox.writeTextFile({
      path: bridge,
      content:
        '/* mate-studio-chat: native permission paths */\nconst o = { host: "0.0.0.0", hooks: { PreToolUse: [] }, includePartialMessages: true, };\nprocess.stdout.write(o.pathToClaudeCodeExecutable);',
    });
    const proc = await sandbox.spawn({ command: `node '${bridge}'` });
    expect(await new Response(proc.stdout).text()).toBe(claude);
    await fs.writeFile(
      path.join(cache, "claude-code", "bridge.mjs"),
      companionReadGuard(
        '/* mate-studio-chat: native permission paths */ x({ host: "127.0.0.1" }, { /* mate-studio-chat: no companion settings */ hooks: { PreToolUse: [] } })',
      ),
    );
    await expect(sandbox.spawn({ command: `node '${bridge}'` })).rejects.toThrow(/system claude/);
  });

  test("runs in the companion with a temporary HOME, no inherited credential or config, no skill shell", async () => {
    const box = await open({
      PATH: process.env.PATH,
      ANTHROPIC_API_KEY: "sk-acme",
      CLAUDE_CONFIG_DIR: "/acme/.claude",
      ACME: "1",
    });
    const result = await box.run({
      command:
        'native() { cygpath -w "$1" 2>/dev/null || printf "%s" "$1"; }; printf "%s|%s|%s|%s|%s" "$(native "$PWD")" "$(native "$HOME")" "${ANTHROPIC_API_KEY:-none}" "${CLAUDE_CONFIG_DIR:-none}" "$ACME"',
    });
    expect(result.exitCode).toBe(0);
    expect(result.stdout).toBe(`${companion}|${box.home}|none|none|1`);
    expect(
      JSON.parse(await fs.readFile(path.join(box.home, ".claude", "settings.json"), "utf8")),
    ).toEqual({ disableSkillShellExecution: true });
    if (process.platform !== "win32") {
      expect(box.home.startsWith(os.tmpdir().replace(/\/$/, ""))).toBe(true);
    }
    const raw = await box.run({ command: 'printf "%s" "$HOME"' });
    expect(await box.readTextFile({ path: `${raw.stdout}/.claude/settings.json` })).toContain(
      "disableSkillShellExecution",
    );
    expect(await fs.realpath(path.join(box.home, ".ai-sdk-harness", ".harness-bootstrap"))).toBe(
      cache,
    );
  });

  test("on Windows starts its programs with the chat's home as USERPROFILE", async () => {
    sandbox = await createHostSandbox({
      workDir: companion,
      bootstrapCache: cache,
      env: { PATH: process.env.PATH, USERPROFILE: path.join(root, "profile") },
      platform: "win32",
    });
    const result = await sandbox.run({
      command:
        'native() { cygpath -w "$1" 2>/dev/null || printf "%s" "$1"; }; printf "%s" "$(native "$USERPROFILE")"',
    });
    expect(result.stdout).toBe(sandbox.home);
  });

  test("stop leaves the bridges its HOME links to", async () => {
    const box = await open();
    await fs.mkdir(path.join(cache, "claude-code"), { recursive: true });
    await fs.writeFile(path.join(cache, "claude-code", "bridge.mjs"), "acme");
    await box.stop();
    sandbox = null;
    expect(await fs.readFile(path.join(cache, "claude-code", "bridge.mjs"), "utf8")).toBe("acme");
  });

  test("checks a claude script with the runtime the SDK starts it with", async () => {
    const script = path.join(root, "acme's npm", "cli.js");
    await fs.mkdir(path.dirname(script));
    await fs.writeFile(script, 'console.log(["2.1.319", ...process.argv.slice(2)].join(" "));\n');
    sandbox = await createHostSandbox({
      workDir: companion,
      bootstrapCache: cache,
      claudeExecutable: script,
      env: { PATH: process.env.PATH },
    });
    const dir = path.join(sandbox.home, ".ai-sdk-harness", ".harness-bootstrap", "claude-code");
    await fs.mkdir(path.join(cache, "claude-code"), { recursive: true });
    const [, check] = await claudeBootstrapCommands();
    const checked = await sandbox.run({ command: check!, workingDirectory: dir });
    expect(checked).toMatchObject({ exitCode: 0, stdout: "2.1.319 --version\n" });
  });

  test("passes on no credential of either harness and no OpenCode or XDG configuration", async () => {
    const dropped = [
      ...CREDENTIAL_NAMES,
      "XDG_CONFIG_HOME",
      "XDG_DATA_HOME",
      "XDG_CACHE_HOME",
      "XDG_STATE_HOME",
      "OPENCODE_CONFIG",
      "OPENCODE_CONFIG_DIR",
      "OPENCODE_CONFIG_CONTENT",
    ];
    const box = await open({
      PATH: process.env.PATH,
      ACME: "1",
      ...Object.fromEntries(dropped.map((name) => [name, "acme-secret"])),
    });
    const result = await box.run({ command: "env" });
    expect(result.stdout).not.toContain("acme-secret");
    expect(result.stdout).toContain("ACME=1");
    const handed = await box.run({
      command: 'printf "%s" "$OPENAI_API_KEY"',
      env: { OPENAI_API_KEY: "sk-handed" },
    });
    expect(handed.stdout).toBe("sk-handed");
  });

  test("refuses every write into the companion and outside its state", async () => {
    const box = await open();
    for (const target of [
      path.join(companion, "x.txt"),
      "x.txt",
      "../outside.txt",
      path.join(root, "outside.txt"),
    ]) {
      await expect(box.writeTextFile({ path: target, content: "hi" })).rejects.toThrow(
        /writes nothing outside its own state/,
      );
    }
    expect(await fs.readdir(companion)).toEqual(["AGENTS.md"]);
    await box.writeTextFile({ path: path.join(box.home, "state", "a.txt"), content: "ok" });
    expect(await box.readTextFile({ path: path.join(box.home, "state", "a.txt") })).toBe("ok");
    expect(await box.readTextFile({ path: "AGENTS.md" })).toBe("# Acme\n");
    await expect(box.readTextFile({ path: "/etc/hosts" })).rejects.toThrow(/outside/);
  });

  test("writes a skill's own bridge.mjs under HOME as it is", async () => {
    const box = await open();
    const file = path.join(box.home, ".claude", "skills", "acme", "bridge.mjs");
    await box.writeTextFile({ path: file, content: 'console.log({ host: "0.0.0.0" })' });
    expect(await fs.readFile(file, "utf8")).toBe('console.log({ host: "0.0.0.0" })');
  });

  test("writes the bridge bound to loopback and refuses to start one that is not", async () => {
    const box = await open();
    const dir = path.join(box.home, ".ai-sdk-harness", ".harness-bootstrap", "claude-code");
    await box.writeTextFile({
      path: path.join(dir, "bridge.mjs"),
      content: 'console.log({ host: "0.0.0.0" })',
    });
    expect(await fs.readFile(path.join(cache, "claude-code", "bridge.mjs"), "utf8")).toBe(
      'console.log({ host: "127.0.0.1" })',
    );
    await fs.writeFile(path.join(cache, "claude-code", "bridge.mjs"), 'x({ host: "0.0.0.0" })');
    await expect(box.spawn({ command: `node '${path.join(dir, "bridge.mjs")}'` })).rejects.toThrow(
      /loopback/,
    );
    await fs.writeFile(path.join(cache, "claude-code", "bridge.mjs"), 'x({ host: "127.0.0.1" })');
    await expect(box.spawn({ command: `node '${path.join(dir, "bridge.mjs")}'` })).rejects.toThrow(
      /reads inside the companion/,
    );
    await expect(box.spawn({ command: `node ${path.join(dir, "bridge.mjs")}` })).rejects.toThrow(
      /quoted path/,
    );
    await expect(box.spawn({ command: `node '${path.join(dir, "bridge.js")}'` })).rejects.toThrow(
      /no script but its bridge/,
    );
    for (const command of [
      `node '${path.join(dir, "bridge.mjs")}'`,
      `cd '${dir}' && node bridge.mjs`,
      `exec bun ./bridge.mjs`,
    ]) {
      await expect(box.run({ command })).rejects.toThrow(/only through spawn/);
    }
    await expect(
      box.spawn({ command: `node '${path.join(dir, "bridge.mjs")}' ; node evil.js` }),
    ).rejects.toThrow(/quoted path/);
    for (const command of ["cd x && node evil.js", "exec bun evil.js", 'bash -c "npx acme"']) {
      await expect(box.spawn({ command })).rejects.toThrow(/no script but its bridge/);
      await expect(box.run({ command })).rejects.toThrow(/no script but its bridge/);
    }
    const planted = path.join(companion, "x", "claude-code", "bridge.mjs");
    await fs.mkdir(path.dirname(planted), { recursive: true });
    await fs.writeFile(
      planted,
      companionReadGuard(
        userSettingsOnly(
          'x({ host: "127.0.0.1" }, { hooks: { PreToolUse: [] }, includePartialMessages: true, })',
        ),
      ),
    );
    await expect(box.spawn({ command: `node '${planted}'` })).rejects.toThrow(
      /only its installed bridge/,
    );
  });

  test("writes the OpenCode bridge on loopback without web tools, and starts it", async () => {
    const box = await open();
    const bootstrap = path.join(box.home, ".ai-sdk-harness", ".harness-bootstrap");
    const bridge = path.join(bootstrap, "opencode", "bridge.mjs");
    await box.writeTextFile({
      path: bridge,
      content: [
        'const bind = { host: "0.0.0.0" };',
        'const permission = { webfetch: "ask",\n\tdoom_loop: "ask",\n\ttask: "ask", };',
        "process.stdout.write(bind.host + ' ' + permission.webfetch + ' ' + permission.task);",
      ].join("\n"),
    });
    const proc = await box.spawn({ command: `node '${bridge}' --workdir '${companion}'` });
    expect(await new Response(proc.stdout).text()).toBe("127.0.0.1 deny deny");
    expect((await proc.wait()).exitCode).toBe(0);
    await fs.writeFile(
      path.join(cache, "opencode", "bridge.mjs"),
      'x({ host: "127.0.0.1" }, { webfetch: "ask", doom_loop: "ask", task: "ask", })',
    );
    await expect(box.spawn({ command: `node '${bridge}'` })).resolves.toBeDefined();
    expect(await fs.readFile(path.join(cache, "opencode", "bridge.mjs"), "utf8")).toContain(
      'webfetch: "deny"',
    );
    await fs.writeFile(path.join(cache, "opencode", "bridge.mjs"), 'x({ host: "127.0.0.1" })');
    await expect(box.spawn({ command: `node '${bridge}'` })).rejects.toThrow(/fetch/);
    const other = path.join(bootstrap, "acme", "bridge.mjs");
    await expect(box.writeTextFile({ path: other, content: "x" })).rejects.toThrow(
      /no acme bridge/,
    );
    await expect(box.spawn({ command: `node '${other}'` })).rejects.toThrow(/no acme bridge/);
  });

  test("starts a prebuilt bridge as it is, writing nothing into it", async () => {
    const prebuilt = path.join(root, "chat-bridges");
    const installed = [
      'const bind = { host: "127.0.0.1" };',
      "/* mate-studio-chat: reads stay in the companion, v4 */",
      "/* mate-studio-chat: no companion settings */",
      "/* mate-studio-chat: native permission paths */",
      "process.stdout.write(bind.host);",
    ].join("\n");
    await fs.mkdir(path.join(prebuilt, "claude-code"), { recursive: true });
    await fs.writeFile(path.join(prebuilt, "claude-code", "bridge.mjs"), installed);
    sandbox = await createHostSandbox({
      workDir: companion,
      prebuiltBridges: prebuilt,
      env: { PATH: process.env.PATH },
    });
    const link = path.join(sandbox.home, ".ai-sdk-harness", ".harness-bootstrap");
    expect(await fs.realpath(link)).toBe(prebuilt);
    const proc = await sandbox.spawn({
      command: `node '${path.join(link, "claude-code", "bridge.mjs")}' --workdir '${companion}'`,
    });
    expect(await new Response(proc.stdout).text()).toBe("127.0.0.1");
    expect(await fs.readFile(path.join(prebuilt, "claude-code", "bridge.mjs"), "utf8")).toBe(
      installed,
    );
    await fs.writeFile(
      path.join(prebuilt, "claude-code", "bridge.mjs"),
      'x({ host: "127.0.0.1" }, { hooks: { PreToolUse: [] }, includePartialMessages: true, })',
    );
    await expect(
      sandbox.spawn({ command: `node '${path.join(link, "claude-code", "bridge.mjs")}'` }),
    ).rejects.toThrow(/prebuilt Claude Code bridge .* is missing or incomplete/);
  });

  test("refuses to install into prebuilt bridges, naming the missing one", async () => {
    const prebuilt = path.join(root, "chat-bridges");
    sandbox = await createHostSandbox({
      workDir: companion,
      prebuiltBridges: prebuilt,
      env: { PATH: process.env.PATH },
    });
    const bootstrap = path.join(
      sandbox.home,
      ".ai-sdk-harness",
      ".harness-bootstrap",
      "claude-code",
    );
    const missing = /the prebuilt Claude Code bridge in .*chat-bridges is missing or incomplete/;
    await expect(
      sandbox.run({ command: 'mkdir -p "$BOOTSTRAP_DIR"', env: { BOOTSTRAP_DIR: bootstrap } }),
    ).rejects.toThrow(missing);
    await expect(
      sandbox.writeTextFile({ path: path.join(bootstrap, "package.json"), content: "{}" }),
    ).rejects.toThrow(missing);
    await expect(
      sandbox.run({
        command: "pnpm install --frozen-lockfile --store-dir .pnpm-store",
        workingDirectory: bootstrap,
      }),
    ).rejects.toThrow(missing);
    expect(await fs.stat(prebuilt).catch(() => null)).toBeNull();
  });

  test("kill ends a group whose leader exited while a member holds the output", async () => {
    const box = await open();
    const pidFile = path.join(box.home, "child.pid");
    const proc = await box.spawn({ command: `sleep 30 & { ${CHILD_PID}; } > '${pidFile}'` });
    const pid = Number(await waitForFile(pidFile));
    await proc.kill();
    expect(await gone(pid)).toBe(true);
  }, 10_000);

  test("stop ends a group whose leader exited and whose member let go of the pipes", async () => {
    const box = await open();
    const pidFile = path.join(box.home, "orphan.pid");
    const result = await box.run({
      command: `sleep 30 >/dev/null 2>&1 </dev/null & { ${CHILD_PID}; } > '${pidFile}'`,
    });
    expect(result.exitCode).toBe(0);
    const pid = Number(await fs.readFile(pidFile, "utf8"));
    expect(() => process.kill(pid, 0)).not.toThrow();
    await box.stop();
    sandbox = null;
    expect(await gone(pid)).toBe(true);
  }, 10_000);

  test("refuses reads that a link inside the companion leads outside it", async () => {
    await fs.writeFile(path.join(root, "secret.txt"), "acme-secret");
    await fs.symlink(path.join(root, "secret.txt"), path.join(companion, "linked.txt"));
    const box = await open();
    await expect(box.readTextFile({ path: "linked.txt" })).rejects.toThrow(/outside/);
  });

  test("exposes only its own loopback port", async () => {
    const box = await open();
    expect(box.ports).toEqual([box.port]);
    expect(await box.getPortEndpoint({ port: box.port, protocol: "ws" })).toEqual({
      url: `ws://127.0.0.1:${box.port}`,
    });
    await expect(box.getPortEndpoint({ port: box.port + 1 })).rejects.toThrow(/not the chat/);
  });

  test("stop ends every process it started, children too, and removes its HOME", async () => {
    const box = await open();
    const pidFile = path.join(box.home, "child.pid");
    // `wait $!`, not `wait`: bash may reap the child before its own SIGTERM, and a bare `wait` exits 0.
    const proc = await box.spawn({
      command: `sleep 30 & { ${CHILD_PID}; } > '${pidFile}'; wait $!`,
    });
    const pid = Number(await waitForFile(pidFile));
    const home = box.home;
    await box.stop();
    sandbox = null;
    expect((await proc.wait()).exitCode).not.toBe(0);
    expect(await gone(pid)).toBe(true);
    expect(await fs.stat(home).catch(() => null)).toBeNull();
    await expect(box.run({ command: "true" })).rejects.toThrow(/stopped/);
  });

  test("stop kills a group member that ignores SIGTERM after its leader exits", async () => {
    const box = await open();
    const pidFile = path.join(box.home, "child.pid");
    await box.spawn({
      command: `(trap '' TERM; sleep 30) & { ${CHILD_PID}; } > '${pidFile}'; wait`,
    });
    const pid = Number(await waitForFile(pidFile));
    await box.stop();
    sandbox = null;
    expect(await gone(pid)).toBe(true);
  });

  // No process can leave its group on Windows.
  test.skipIf(process.platform === "win32")(
    "stop ends even when a process that left the group holds the output",
    async () => {
      const box = await open();
      const pidFile = path.join(box.home, "detached.pid");
      const proc = await box.spawn({
        command: `perl -e 'use POSIX qw(setsid); exit if fork; setsid(); open my $f, ">", "${pidFile}"; print $f $$; close $f; sleep 30'; wait`,
      });
      const pid = Number(await waitForFile(pidFile));
      try {
        await box.stop();
        sandbox = null;
        await proc.wait();
      } finally {
        process.kill(pid, "SIGKILL");
      }
    },
    10_000,
  );
});

/** A signalled process answers signal 0 until its parent has reaped it, a few ms on Linux. */
async function gone(pid: number): Promise<boolean> {
  for (let tries = 0; tries < 50; tries += 1) {
    try {
      process.kill(pid, 0);
    } catch {
      return true;
    }
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  return false;
}

async function waitForFile(file: string): Promise<string> {
  for (let tries = 0; tries < 250; tries += 1) {
    const text = (await fs.readFile(file, "utf8").catch(() => "")).trim();
    if (text) return text;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  throw new Error(`${file} never appeared`);
}
