import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { afterEach, describe, expect, test } from "bun:test";

import { companionFrameworkConfigPath } from "./policy";
import {
  checkSecretAccess,
  secretRefusal,
  shellWords,
  type SecretGuardDeps,
  type SecretGuardScope,
  type SecretToolCall,
} from "./secret-guard";
import type { SecretRefusalCause } from "./secret-refusal-cause";

const GITHUB_TOKEN = ["ghp", "wWPw5k4aXcaT4fNP0UcnZwJUVFk6LO0pINUx"].join("_");

const tempRoots: string[] = [];

function scope(config?: string): SecretGuardScope {
  const companionPath = fs.mkdtempSync(path.join(os.tmpdir(), "secret-guard-"));
  tempRoots.push(companionPath);
  if (config !== undefined) {
    const configPath = companionFrameworkConfigPath(companionPath);
    fs.mkdirSync(path.dirname(configPath), { recursive: true });
    fs.writeFileSync(configPath, config, "utf8");
  }
  return {
    companionPath,
    isCompanionPath: (filePath) => filePath.startsWith(companionPath),
  };
}

afterEach(() => {
  for (const dir of tempRoots.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

describe("shellWords", () => {
  test("splits on operators and redirects, keeping quoted strings whole", () => {
    expect(shellWords(`echo TOKEN=x >>.env && cat 'a b' "c" | tee -a out.log`)).toEqual([
      "echo",
      "TOKEN=x",
      ".env",
      "cat",
      "a b",
      "c",
      "tee",
      "-a",
      "out.log",
    ]);
  });

  test("skips heredoc bodies", () => {
    expect(shellWords("cat <<'EOF' > note.md\nsee .env\nEOF\nls")).toEqual([
      "cat",
      "note.md",
      "ls",
    ]);
  });
});

describe("checkSecretAccess: file tools", () => {
  test("blocks reading .env and names the path and the switch", async () => {
    const refusal = await checkSecretAccess({ kind: "read", paths: ["acme/.env"] }, scope());
    expect(refusal).toContain("acme/.env");
    expect(refusal).toContain("secrets");
  });

  test("blocks writing .env.local", async () => {
    const refusal = await checkSecretAccess(
      { kind: "write", writes: [{ path: "acme/.env.local", content: "KEY=1\n" }] },
      scope(),
    );
    expect(refusal).toContain("acme/.env.local");
    expect(refusal).not.toContain("KEY=1");
  });

  test("blocks a differently-cased .Env", async () => {
    expect(await checkSecretAccess({ kind: "read", paths: ["acme/.Env"] }, scope())).toContain(
      "acme/.Env",
    );
  });

  test("lets the example file through", async () => {
    expect(await checkSecretAccess({ kind: "read", paths: ["acme/.env.example"] }, scope())).toBe(
      null,
    );
  });

  test("allows everything after an opt-out", async () => {
    const optedOut = scope("secrets:\n  guardrails: false\n");
    expect(await checkSecretAccess({ kind: "read", paths: ["acme/.env"] }, optedOut)).toBe(null);
  });

  test("enforces an extra deny pattern from config", async () => {
    const extra = scope('secrets:\n  deny: ["config/master.key.enc"]\n');
    expect(
      await checkSecretAccess({ kind: "read", paths: ["/r/config/master.key.enc"] }, extra),
    ).not.toBe(null);
  });
});

describe("checkSecretAccess: shell commands", () => {
  test.each([
    "cat acme/.env",
    "source .env",
    "cp .env backup",
    "echo TOKEN=x >> .env",
    "jq . .env",
    "jq -rf server.key acme.json",
    "jq --from-file server.key acme.json",
    "jq server.key acme.json -f",
    "cat jq .env",
    "jq -R {'{key:.}',acme}.key",
    "jq server.key $ACME",
    'jq .env "$(echo -f)"',
    "jq '-Lacme.key' .",
    "jq 'server.key' '-f'",
    "jq .env ~-",
    `jq -n 'import "./.env" as $acme; $acme[0].key'`,
  ])("blocks %s", async (command) => {
    expect(await checkSecretAccess({ kind: "shell", command }, scope())).not.toBe(null);
  });

  test.each([
    "cat .env.example",
    "diff .env.example .env.sample",
    'git commit -m "ignore .env files"',
    "ls src",
    "jq -e .env.ACME_FLAG ~/.acme/settings.json",
    "jq -r '.scripts | to_entries[] | .key' package.json",
  ])("allows %s", async (command) => {
    expect(await checkSecretAccess({ kind: "shell", command }, scope())).toBe(null);
  });

  test("checks the value of a --flag=path word", async () => {
    expect(
      await checkSecretAccess({ kind: "shell", command: "docker run --env-file=.env x" }, scope()),
    ).not.toBe(null);
  });
});

describe("checkSecretAccess: searches", () => {
  test("blocks a search inside a secret file", async () => {
    expect(
      await checkSecretAccess({ kind: "search", paths: ["acme/.env"], globs: [""] }, scope()),
    ).toContain("acme/.env");
  });

  test("blocks a search whose glob is aimed at secret files", async () => {
    expect(
      await checkSecretAccess({ kind: "search", paths: ["acme"], globs: [".env*"] }, scope()),
    ).toContain(".env*");
  });

  test("names the alternatives limit when a glob is past it", async () => {
    const glob = "{a,b}".repeat(7);
    const refusal = await checkSecretAccess(
      { kind: "search", paths: ["acme"], globs: [glob] },
      scope(),
    );
    expect(refusal).toContain(glob);
    expect(refusal).toContain("more than 64");
  });

  test("lets an ordinary search through", async () => {
    expect(
      await checkSecretAccess({ kind: "search", paths: ["acme/src"], globs: ["*.ts"] }, scope()),
    ).toBe(null);
    expect(
      await checkSecretAccess(
        { kind: "search", paths: ["acme/.env.example"], globs: [""] },
        scope(),
      ),
    ).toBe(null);
  });
});

describe("checkSecretAccess: companion content scan", () => {
  test("blocks a companion write containing a token, naming the rule but not the token", async () => {
    const guarded = scope();
    const target = path.join(guarded.companionPath, "notes", "design.md");
    const refusal = await checkSecretAccess(
      { kind: "write", writes: [{ path: target, content: `token: ${GITHUB_TOKEN}\n` }] },
      guarded,
    );
    expect(refusal).toContain("@secretlint/secretlint-rule-github");
    expect(refusal).toContain(target);
    expect(refusal).not.toContain(GITHUB_TOKEN);
  });

  test("lets a clean companion write through", async () => {
    const guarded = scope();
    const target = path.join(guarded.companionPath, "notes", "design.md");
    expect(
      await checkSecretAccess(
        { kind: "write", writes: [{ path: target, content: "Set GITHUB_TOKEN yourself.\n" }] },
        guarded,
      ),
    ).toBe(null);
  });

  test("does not scan product code writes", async () => {
    let scanned = false;
    const refusal = await checkSecretAccess(
      { kind: "write", writes: [{ path: "/repo/src/app.ts", content: GITHUB_TOKEN }] },
      scope(),
      {
        scan: async () => {
          scanned = true;
          return [];
        },
      },
    );
    expect(refusal).toBe(null);
    expect(scanned).toBe(false);
  });

  test("a scanner error blocks the write", async () => {
    const guarded = scope();
    const refusal = await checkSecretAccess(
      {
        kind: "write",
        writes: [{ path: path.join(guarded.companionPath, "a.md"), content: "x" }],
      },
      guarded,
      {
        scan: async () => {
          throw new Error("engine exploded");
        },
      },
    );
    expect(refusal).toContain("could not be scanned");
  });
});

describe("secretRefusal: cause", () => {
  const companionWrite = (guarded: SecretGuardScope): SecretToolCall => ({
    kind: "write",
    writes: [{ path: path.join(guarded.companionPath, "a.md"), content: "x" }],
  });
  const shell = (command: string): SecretToolCall => ({ kind: "shell", command });
  const rows: [
    string,
    (guarded: SecretGuardScope) => SecretToolCall,
    SecretGuardDeps,
    SecretRefusalCause,
  ][] = [
    [
      "read",
      () => ({ kind: "read", paths: ["acme/.env"] }),
      {},
      { cause: "file-name", pattern: ".env" },
    ],
    [
      "brace limit",
      () => ({ kind: "search", paths: ["acme"], globs: ["{a,b}".repeat(7)] }),
      {},
      { cause: "brace-limit" },
    ],
    [
      "policy write",
      (guarded) => ({
        kind: "write",
        writes: [
          {
            path: companionFrameworkConfigPath(guarded.companionPath),
            content: "false",
            result: { kind: "replace", edits: [{ oldText: "true", newText: "false", all: false }] },
          },
        ],
      }),
      {},
      { cause: "policy-write" },
    ],
    [
      "scan failure",
      companionWrite,
      {
        scan: async () => {
          throw new Error("engine exploded");
        },
      },
      { cause: "scan-failure" },
    ],
    [
      "content finding",
      companionWrite,
      { scan: async (target) => [{ path: target, ruleId: "acme-rule", line: 1 }] },
      { cause: "content-finding" },
    ],
    [
      "assignment",
      () => shell("DOTENV_CONFIG_PATH=acme/.env bash run.sh"),
      {},
      { cause: "file-name", pattern: ".env", program: "bash", quoted: false, assignment: true },
    ],
    [
      "segment",
      () => shell("cd acme && cat .npmrc"),
      {},
      { cause: "file-name", pattern: ".npmrc", program: "cat", quoted: false, assignment: false },
    ],
    [
      "git check-ignore",
      () => shell("git check-ignore -v acme/.npmrc"),
      {},
      {
        cause: "file-name",
        pattern: ".npmrc",
        program: "git",
        gitSubcommand: "check-ignore",
        quoted: false,
        assignment: false,
      },
    ],
    [
      "git -C",
      () => shell("git -C acme show HEAD:acme/.npmrc"),
      {},
      {
        cause: "file-name",
        pattern: ".npmrc",
        program: "git",
        gitSubcommand: "show",
        quoted: false,
        assignment: false,
      },
    ],
    [
      "git alias",
      () => shell("git acme-alias acme/.npmrc"),
      {},
      {
        cause: "file-name",
        pattern: ".npmrc",
        program: "git",
        gitSubcommand: "other",
        quoted: false,
        assignment: false,
      },
    ],
    [
      "line continuation",
      () => shell("cat \\\n  .npmrc"),
      {},
      { cause: "file-name", pattern: ".npmrc", program: "cat", quoted: false, assignment: false },
    ],
    [
      "redirect ampersand",
      () => shell("cat 2>&1 .npmrc"),
      {},
      { cause: "file-name", pattern: ".npmrc", program: "cat", quoted: false, assignment: false },
    ],
  ];

  test.each(rows)("%s", async (_, call, deps, expected) => {
    const guarded = scope("secrets:\n  guardrails: true\n");
    const refusal = await secretRefusal(call(guarded), guarded, deps);
    expect(refusal?.cause).toEqual(expected);
    expect(await checkSecretAccess(call(guarded), guarded, deps)).toBe(refusal?.message ?? "");
  });
});
