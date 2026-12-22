#!/usr/bin/env bun
/**
 *   bun scripts/verify-image.ts --image mate-appliance:local --mate-version 0.17.0-canary.3
 */
import { spawnSync, type SpawnSyncReturns } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { findContainerRuntime } from "../src/container-runtime";
import { readImageInputs, REQUIRED_TOOL_COMMANDS } from "../src/image-inputs";

interface Check {
  name: string;
  ok: boolean;
  detail: string;
}

function option(argv: string[], name: string): string | null {
  const index = argv.indexOf(`--${name}`);
  return index === -1 ? null : (argv[index + 1] ?? null);
}

export interface ImageProbe {
  (
    args: string[],
    options?: { network?: boolean; volumes?: string[]; user?: string },
  ): {
    status: number;
    stdout: string;
    stderr: string;
  };
}

function probeFor(runtime: string, image: string): ImageProbe {
  return (args, options = {}) => {
    const result = spawnSync(
      runtime,
      [
        "run",
        "--rm",
        ...(options.network === false ? ["--network", "none"] : []),
        ...(options.user ? ["--user", options.user] : []),
        ...(options.volumes ?? []).flatMap((volume) => ["--volume", volume]),
        "--entrypoint",
        "bash",
        image,
        "-lc",
        args.join(" "),
      ],
      { encoding: "utf8" },
    );
    return {
      status: result.status ?? 1,
      stdout: result.stdout ?? "",
      stderr: result.stderr ?? "",
    };
  };
}

export const FULLY_LOADED_COMPANION = `type: companion
git: auto
allowedAgents:
  - claude
  - opencode
packageManagers:
  - bun
capabilities:
  - name: openspec
  - name: rtk
  - name: react-doctor
  - name: context-mode
`;

export function makeFreshCompanion(root: string): string {
  const companion = path.join(root, "acme");
  fs.mkdirSync(path.join(companion, ".mate", "config"), { recursive: true });
  fs.writeFileSync(
    path.join(companion, ".mate", "config", "framework.yaml"),
    FULLY_LOADED_COMPANION,
  );
  fs.mkdirSync(path.join(companion, "docs"), { recursive: true });
  fs.writeFileSync(path.join(companion, "docs", "README.md"), "# Acme\n");
  spawnSync("git", ["init", "-q", companion], { stdio: "ignore" });
  spawnSync("git", ["-C", companion, "add", "-A"], { stdio: "ignore" });
  spawnSync(
    "git",
    ["-C", companion, "-c", "user.email=a@b.c", "-c", "user.name=T", "commit", "-qm", "init"],
    { stdio: "ignore" },
  );
  addUnreachableOrigin(companion);
  return companion;
}

function addUnreachableOrigin(companion: string): void {
  spawnSync(
    "git",
    ["-C", companion, "remote", "add", "origin", "https://git.example.invalid/acme.git"],
    { stdio: "ignore" },
  );
}

export function runChecks(
  probe: ImageProbe,
  expected: {
    mateVersion: string;
    opencodeVersion: string;
    claudeVersion: string;
    uid: number;
    user: string;
  },
): Check[] {
  const checks: Check[] = [];
  const add = (name: string, ok: boolean, detail: string) => checks.push({ name, ok, detail });

  const version = probe(["mate", "--version"], { network: false });
  const reported = version.stdout.trim().split("\n").pop() ?? "";
  add(
    "the image contains the version it claims",
    reported === expected.mateVersion,
    `mate --version reported "${reported}", expected "${expected.mateVersion}"`,
  );

  const opencode = probe(["opencode", "--version"], { network: false });
  add(
    "the agent command is present at the pinned version",
    opencode.stdout.trim().replace(/^opencode v/, "") === expected.opencodeVersion,
    `opencode --version reported "${opencode.stdout.trim()}", expected "${expected.opencodeVersion}"`,
  );

  const claude = probe(["claude", "--version"], { network: false });
  add(
    "Claude Code is present at the pinned version",
    claude.stdout.trim().split(" ")[0] === expected.claudeVersion,
    `claude --version reported "${claude.stdout.trim()}", expected "${expected.claudeVersion}"`,
  );

  for (const command of ["node", "bun", "git", "ssh", ...REQUIRED_TOOL_COMMANDS]) {
    const found = probe([`command -v ${command}`], { network: false });
    add(
      `${command} resolves on PATH`,
      found.status === 0,
      found.stdout.trim() || found.stderr.trim(),
    );
  }

  const trust = probe([
    "git ls-remote https://github.com/uniqbit-ag/mate-cli >/dev/null && echo ok",
  ]);
  add("Git can verify a remote's certificate", trust.stdout.includes("ok"), trust.stderr.trim());

  const prebuilt = probe(
    [
      'node -e \'const p=require("/opt/mate/prebuilt/node_modules/context-mode/package.json");' +
        "console.log(p.version)'",
    ],
    { network: false },
  );
  add(
    "the prebuilt workspace holds installed packages",
    prebuilt.status === 0 && prebuilt.stdout.trim().length > 0,
    prebuilt.stdout.trim() || prebuilt.stderr.trim(),
  );

  const bundledPlugin = probe(
    [
      "test -f /opt/mate/tools/node_modules/@uniqbit/mate-core/opencode-plugin/server.ts",
      "&& echo ok",
    ],
    { network: false },
  );
  add(
    "the installed mate-core bundles the OpenCode plugin",
    bundledPlugin.stdout.includes("ok"),
    bundledPlugin.stderr.trim(),
  );

  const assets = probe(
    [
      "test -f /opt/mate/prebuilt/node_modules/context-mode/build/adapters/opencode/plugin.js",
      "&& test -f /opt/mate/prebuilt/node_modules/context-mode/skills/context-mode/SKILL.md",
      "&& echo ok",
    ],
    { network: false },
  );
  add(
    "the prebuilt workspace carries its generated assets",
    assets.stdout.includes("ok"),
    assets.stderr.trim(),
  );

  const native = probe(
    ["node -e \"require('/opt/mate/prebuilt/node_modules/better-sqlite3')\"", "&& echo ok"],
    { network: false },
  );
  add("native modules in the bundle load", native.stdout.includes("ok"), native.stderr.trim());

  const relocated = probe(
    [
      "cp -r /opt/mate/prebuilt /tmp/relocated",
      "&& node -e \"require('/tmp/relocated/node_modules/better-sqlite3')\"",
      "&& node -e \"require('/tmp/relocated/node_modules/context-mode/package.json')\"",
      "&& test -f /tmp/relocated/node_modules/context-mode/build/adapters/opencode/plugin.js",
      "&& echo ok",
    ],
    { network: false },
  );
  add(
    "the bundle still works after being copied to another path",
    relocated.stdout.includes("ok"),
    relocated.stderr.trim(),
  );

  const chatBridges = probe(
    [
      'if [ -z "$MATE_STUDIO_CHAT_BRIDGES" ]; then ! test -e /opt/mate/chat-bridges; else',
      '! test -w "$MATE_STUDIO_CHAT_BRIDGES/claude-code"',
      "&& bun /opt/mate/tools/node_modules/@uniqbit/mate-core/src/lib/studio-chat/prepare-bridges.ts",
      '--check "$MATE_STUDIO_CHAT_BRIDGES"; fi',
      "&& echo ok",
    ],
    { network: false },
  );
  add(
    "Studio Chat's bridge is absent, or prebuilt and starts offline without installing",
    chatBridges.stdout.trim().endsWith("ok"),
    chatBridges.stderr.trim(),
  );

  const clean = probe(
    [
      "! test -e /home/mate/.mate/update-state-uniqbit-mate.yaml",
      "&& ! test -e /home/mate/.mate/update-state-uniqbit-mate-canary.yaml",
      "&& ! test -e /home/mate/.mate/update-notice-uniqbit-mate.yaml",
      "&& ! test -e /home/mate/.mate/update-notice-uniqbit-mate-canary.yaml",
      "&& ! test -e /root/.mate",
      "&& ! test -e /home/mate/.gitconfig",
      "&& ! test -e /etc/mate/appliance.yaml",
      "&& ! test -e /home/mate/.opencode/auth.json",
      "&& echo ok",
    ],
    { network: false },
  );
  add(
    "no credential, identity, configuration or update state is baked in",
    clean.stdout.includes("ok"),
    clean.stderr.trim(),
  );

  const identity = probe(["id -u; id -un; stat -c '%u' /home/mate; stat -c '%u' /companions"], {
    network: false,
  });
  const [uid, name, homeOwner, companionsOwner] = identity.stdout.trim().split("\n");
  add(
    "the default user is unprivileged",
    uid === String(expected.uid) && uid !== "0",
    `runs as ${name} (uid ${uid})`,
  );
  add(
    "the running user owns its home directory and the companions mount point",
    homeOwner === String(expected.uid) && companionsOwner === String(expected.uid),
    `home owned by ${homeOwner}, /companions by ${companionsOwner}`,
  );

  const updater = probe(['test "$DISABLE_AUTOUPDATER" = 1 && echo ok'], { network: false });
  add(
    "the Claude auto-updater is disabled so the pinned version stays in force",
    updater.stdout.includes("ok"),
    updater.stderr.trim(),
  );

  return checks;
}

export function runLayerScan(runtime: string, image: string, workDir: string): Check[] {
  const archive = path.join(workDir, "image.tar");
  try {
    const result = scanLayers(runtime, image, archive, path.join(workDir, "layer"));
    return [
      {
        name: "every layer, including intermediate ones, is free of credentials",
        ok: result.ok,
        detail: result.detail,
      },
    ];
  } finally {
    fs.rmSync(archive, { force: true });
  }
}

const FORBIDDEN_PATH =
  /(^|\/)(\.npmrc|\.netrc|\.git-credentials|\.gitconfig|id_rsa|id_ecdsa|id_ed25519|auth\.json|\.?credentials(\.json)?|\.docker\/config\.json|update-(?:state|notice)-[^/]*\.yaml)$/;

/** npm's own default config, which the npm package of the digest-pinned Node base image ships. */
const BASE_IMAGE_FILES = new Set(["usr/local/lib/node_modules/npm/.npmrc"]);

const NPM_CREDENTIAL =
  /^\s*(?:[^#;=\n]*:)?(?:_auth|_authToken|_password|username|password|cert|key|certfile|keyfile)\s*=/im;

const LISTING_BUFFER = 1024 * 1024 * 1024;

function spawnFailure(result: SpawnSyncReturns<string>, fallback: string): string {
  return result.error?.message ?? (result.stderr?.trim() || fallback);
}

/** Names the archive without its folder: GNU tar takes `C:` in a path for a remote host. */
function tarArgs(mode: string, archive: string, ...members: string[]): [string[], { cwd: string }] {
  return [[mode, path.basename(archive), ...members], { cwd: path.dirname(archive) }];
}

function scanLayers(
  runtime: string,
  image: string,
  archive: string,
  layerFile: string,
): { ok: boolean; detail: string } {
  const saved = spawnSync(runtime, ["save", "--output", archive, image], { encoding: "utf8" });
  if (saved.status !== 0) {
    return { ok: false, detail: `could not export the image: ${spawnFailure(saved, "no output")}` };
  }

  const [args, options] = tarArgs("-xOf", archive, "manifest.json");
  const manifest = spawnSync("tar", args, { ...options, encoding: "utf8" });
  const layers = manifest.status === 0 ? manifestLayers(manifest.stdout) : null;
  if (layers === null) {
    return {
      ok: false,
      detail: `could not read the layers from manifest.json: ${manifest.status === 0 ? "no layers listed" : spawnFailure(manifest, "no output")}`,
    };
  }

  const offenders: string[] = [];
  for (const layer of layers) {
    const listing = listLayer(archive, layer, layerFile);
    if (typeof listing === "string") {
      return { ok: false, detail: `could not list layer ${layer}: ${listing}` };
    }
    for (const entry of listing.entries) {
      const entryPath = entry.replace(/^\.\//, "");
      if (!FORBIDDEN_PATH.test(entryPath)) continue;
      if (BASE_IMAGE_FILES.has(entryPath) && listing.harmless.has(entry)) continue;
      offenders.push(`${layer}: ${entryPath}`);
    }
  }
  return { ok: offenders.length === 0, detail: offenders.join("\n") || "none" };
}

function manifestLayers(text: string): string[] | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return null;
  }
  if (!Array.isArray(parsed) || parsed.length === 0) return null;
  const layers: string[] = [];
  for (const entry of parsed) {
    const listed: unknown = (entry as { Layers?: unknown } | null)?.Layers;
    if (!Array.isArray(listed) || listed.some((layer) => typeof layer !== "string")) return null;
    layers.push(...(listed as string[]));
  }
  return layers.length === 0 ? null : [...new Set(layers)];
}

interface LayerListing {
  entries: string[];
  /** The base image's own files that hold no credential. */
  harmless: Set<string>;
}

function holdsNoCredential(layerFile: string, entry: string): boolean {
  const [args, options] = tarArgs("-xOf", layerFile, entry);
  const read = spawnSync("tar", args, { ...options, encoding: "utf8" });
  return read.status === 0 && !NPM_CREDENTIAL.test(read.stdout);
}

function listLayer(archive: string, layer: string, layerFile: string): LayerListing | string {
  const out = fs.openSync(layerFile, "w");
  try {
    const [args, options] = tarArgs("-xOf", archive, layer);
    const extracted = spawnSync("tar", args, {
      ...options,
      stdio: ["ignore", out, "pipe"],
      encoding: "utf8",
    });
    if (extracted.status !== 0) return spawnFailure(extracted, "not in the archive");
  } finally {
    fs.closeSync(out);
  }
  try {
    const [args, options] = tarArgs("-tf", layerFile);
    const listed = spawnSync("tar", args, {
      ...options,
      encoding: "utf8",
      maxBuffer: LISTING_BUFFER,
    });
    if (listed.error || listed.status !== 0)
      return spawnFailure(listed, "not a readable tar archive");
    const entries = listed.stdout.split("\n").filter(Boolean);
    const harmless = entries.filter(
      (entry) =>
        BASE_IMAGE_FILES.has(entry.replace(/^\.\//, "")) && holdsNoCredential(layerFile, entry),
    );
    return { entries, harmless: new Set(harmless) };
  } finally {
    fs.rmSync(layerFile, { force: true });
  }
}

export const VERIFY_TOKEN = "verify-image-access-token-000000000000";

export const TERMINAL_PROBE = `
const [agent, port, token] = process.argv.slice(1);
const fs = require("node:fs");
const agents = () =>
  fs.readdirSync("/proc").filter((p) => /^\\d+$/.test(p)).flatMap((p) => {
    try {
      const cmd = fs.readFileSync("/proc/" + p + "/cmdline", "utf8").split("\\0");
      const exe = (cmd[0] || "").split("/").pop();
      return exe === "claude" || exe === "opencode" ? [exe] : [];
    } catch { return []; }
  });
const origin = "http://127.0.0.1:" + port;
const headers = { origin, cookie: "mate_studio_" + port + "=" + token };
const result = { ready: false, sawAgent: false, left: [], output: "", reason: "" };
const ws = new WebSocket("ws://127.0.0.1:" + port + "/api/terminal", { headers });
ws.binaryType = "arraybuffer";
let sessionId = null;
ws.onopen = () => ws.send(JSON.stringify({ type: "start", agent, companion: "", cols: 120, rows: 40 }));
ws.onmessage = (event) => {
  if (typeof event.data !== "string") { result.output += new TextDecoder().decode(event.data); return; }
  const message = JSON.parse(event.data);
  if (message.type === "ready") { result.ready = true; sessionId = message.sessionId; }
  else if (message.type === "error" || message.type === "exit") result.reason = JSON.stringify(message);
};
const deadline = Date.now() + 90000;
while (Date.now() < deadline && !result.sawAgent && !result.reason) {
  await Bun.sleep(500);
  if (agents().includes(agent)) result.sawAgent = true;
}
if (sessionId) {
  await fetch(origin + "/api/terminal/sessions/end", {
    method: "POST",
    headers: { ...headers, "content-type": "application/json" },
    body: JSON.stringify({ id: sessionId }),
  });
}
for (let i = 0; i < 30 && agents().length > 0; i++) await Bun.sleep(500);
result.left = agents();
result.output = result.output.replace(/\\x1b\\[[0-9;?]*[A-Za-z]/g, "").slice(-400);
ws.close();
console.log(JSON.stringify(result));
process.exit(0);
`;

const STUDIO_READINESS_BUDGET_MS = 20 * 60_000;

export function runOfflineStartup(runtime: string, image: string, companionsDir: string): Check[] {
  const name = `mate-verify-${Math.random().toString(36).slice(2, 10)}`;
  const volume = `${name}-companions`;
  const studioPort = 4097;
  const checks: Check[] = [];

  // A volume, not a host bind mount: with a container runtime inside a VM, each
  // of the some thirty thousand files preparation copies would cross the host
  // boundary, a twenty-minute startup instead of a 25-second one.
  spawnSync(runtime, ["volume", "create", volume], { stdio: "ignore" });
  const seeded = spawnSync(
    runtime,
    [
      "run",
      "--rm",
      "--volume",
      `${companionsDir}:/seed:ro,z`,
      "--volume",
      `${volume}:/companions`,
      "--user",
      "0:0",
      "--entrypoint",
      "bash",
      image,
      "-lc",
      "cp -r /seed/. /companions/ && chown -R 10001:10001 /companions",
    ],
    { encoding: "utf8" },
  );
  if (seeded.status !== 0) {
    spawnSync(runtime, ["volume", "rm", "--force", volume], { stdio: "ignore" });
    return [
      {
        name: "a freshly cloned companion can be placed on the companions volume",
        ok: false,
        detail: seeded.stderr.trim(),
      },
    ];
  }

  const container = spawnSync(
    runtime,
    [
      "run",
      "--detach",
      "--name",
      name,
      "--network",
      "none",
      "--env",
      `MATE_STUDIO_TOKEN=${VERIFY_TOKEN}`,
      "--volume",
      `${volume}:/companions`,
      image,
    ],
    { encoding: "utf8" },
  );

  if (container.status !== 0) {
    spawnSync(runtime, ["volume", "rm", "--force", volume], { stdio: "ignore" });
    checks.push({
      name: "the container starts offline against a fresh companion",
      ok: false,
      detail: container.stderr.trim(),
    });
    return checks;
  }

  const readLogs = (): string => {
    const result = spawnSync(runtime, ["logs", name], { encoding: "utf8" });
    return `${result.stdout ?? ""}${result.stderr ?? ""}`;
  };
  const running = (): boolean =>
    spawnSync(runtime, ["inspect", "-f", "{{.State.Running}}", name], {
      encoding: "utf8",
    }).stdout.trim() === "true";

  // Read from /proc: the slim base image carries no `ps`.
  const processTree = (): string =>
    spawnSync(
      runtime,
      [
        "exec",
        name,
        "bash",
        "-lc",
        'for p in /proc/[0-9]*/cmdline; do tr "\\0" " " < "$p" 2>/dev/null; echo; done',
      ],
      { encoding: "utf8" },
    ).stdout ?? "";
  const httpStatus = (port: number): string =>
    spawnSync(
      runtime,
      [
        "exec",
        name,
        "node",
        "-e",
        `fetch("http://127.0.0.1:${port}/", { headers: { cookie: "mate_studio_${port}=${VERIFY_TOKEN}" } }).then((r) => console.log(r.status), () => console.log(""))`,
      ],
      { encoding: "utf8", timeout: 20_000 },
    ).stdout?.trim() ?? "";
  const installers =
    /\b(npm|pnpm|yarn|bun (add|install|pm)|uv (pip|tool|add)|pip|cargo|node-gyp|prebuild-install|curl \S*install)\b/;

  try {
    let ready = false;
    let sawInstaller = "";
    const deadline = Date.now() + STUDIO_READINESS_BUDGET_MS;
    while (Date.now() < deadline) {
      const tree = processTree();
      const offending = tree.split("\n").filter((line) => installers.test(line));
      if (offending.length > 0) sawInstaller = offending.join("\n");

      if (httpStatus(studioPort).startsWith("2")) {
        ready = true;
        break;
      }
      if (!running()) break;
      spawnSync("sleep", ["3"]);
    }

    const logs = readLogs();
    checks.push({
      name: "startup prepares dependencies from the filesystem alone",
      ok: ready,
      detail: logs.slice(-2000),
    });

    checks.push({
      name: "no package manager or installer runs in the container at any point",
      ok: sawInstaller === "",
      detail: sawInstaller || "none",
    });

    const studio = httpStatus(studioPort);
    checks.push({
      name: "Studio answers over HTTP with its access token",
      ok: studio.startsWith("2"),
      detail: `port ${studioPort} returned ${studio || "nothing"}`,
    });

    const idle = processTree()
      .split("\n")
      .filter((line) => /(^|\/)(claude|opencode)( |$)/.test(line.split(" ")[0] ?? ""));
    checks.push({
      name: "no agent runs before a terminal starts one",
      ok: idle.length === 0,
      detail: idle.join("\n") || "none",
    });
    for (const agent of ["claude", "opencode"] as const) {
      const probe = spawnSync(
        runtime,
        ["exec", name, "bun", "-e", TERMINAL_PROBE, agent, String(studioPort), VERIFY_TOKEN],
        { encoding: "utf8", timeout: 180_000 },
      );
      let outcome: {
        ready?: boolean;
        sawAgent?: boolean;
        left?: string[];
        output?: string;
        reason?: string;
      } = {};
      try {
        outcome = JSON.parse(probe.stdout.trim().split("\n").pop() ?? "{}");
      } catch {}
      const tree = processTree()
        .split("\n")
        .filter((line) => installers.test(line));
      if (tree.length > 0) sawInstaller = tree.join("\n");
      checks.push({
        name: `the terminal launches ${agent} offline and ending it leaves no agent`,
        ok:
          outcome.ready === true &&
          outcome.sawAgent === true &&
          (outcome.left ?? ["?"]).length === 0,
        detail: [
          `status ${probe.status ?? "none"}`,
          JSON.stringify(outcome).slice(0, 800),
          probe.stderr.trim().slice(0, 500),
        ].join("\n"),
      });
    }

    checks.push({
      name: "no installer runs while the agents launch",
      ok: sawInstaller === "",
      detail: sawInstaller || "none",
    });

    const seededConfig = fs.readFileSync(
      path.join(companionsDir, "acme", ".mate", "config", "framework.yaml"),
      "utf8",
    );
    const servedConfig = spawnSync(
      runtime,
      ["exec", name, "cat", "/companions/acme/.mate/config/framework.yaml"],
      { encoding: "utf8" },
    ).stdout;
    const configUnchanged = servedConfig === seededConfig;
    checks.push({
      name: "the companion's configuration is byte-identical after startup",
      ok: configUnchanged,
      detail: configUnchanged ? "unchanged" : servedConfig.slice(0, 500),
    });

    spawnSync(runtime, ["stop", "--time", "30", name], { encoding: "utf8" });
    const status = spawnSync(runtime, ["inspect", "-f", "{{.State.ExitCode}}", name], {
      encoding: "utf8",
    });
    checks.push({
      name: "a stop exits zero with nothing left running",
      ok: status.stdout.trim() === "0",
      detail: `exit status ${status.stdout.trim()}`,
    });
  } finally {
    spawnSync(runtime, ["rm", "--force", name], { stdio: "ignore" });
    spawnSync(runtime, ["volume", "rm", "--force", volume], { stdio: "ignore" });
  }

  return checks;
}

export function runRetainedHomeVolume(runtime: string, image: string): Check[] {
  const volume = `mate-verify-${Math.random().toString(36).slice(2, 10)}-home`;
  const checks: Check[] = [];
  const onVolume = (entrypoint: string, args: string[]) =>
    spawnSync(
      runtime,
      [
        "run",
        "--rm",
        "--network",
        "none",
        "--volume",
        `${volume}:/home/mate`,
        "--env",
        `MATE_STUDIO_TOKEN=${VERIFY_TOKEN}`,
        ...(entrypoint === "bash"
          ? ["--entrypoint", "bash", image, "-lc", args.join(" ")]
          : [image]),
      ],
      { encoding: "utf8", timeout: 300_000 },
    );

  spawnSync(runtime, ["volume", "create", volume], { stdio: "ignore" });
  try {
    const fresh = onVolume("entrypoint", []);
    const freshState = onVolume("bash", [
      "touch /home/mate/.write-probe && rm /home/mate/.write-probe",
      "&& test -d /home/mate/.claude && test -d /home/mate/.config/opencode",
      "&& echo ok",
    ]);
    checks.push({
      name: "a fresh home volume starts usable offline",
      ok: freshState.stdout.includes("ok"),
      detail: `${fresh.stderr.trim().slice(-500)}\n${freshState.stderr.trim()}`,
    });

    const seeded = onVolume("bash", [
      "rm -rf /home/mate/.config/opencode",
      `&& echo '{"oauthAccount":"claude-login"}' > /home/mate/.claude.json`,
      "&& echo claude-credentials > /home/mate/.claude/.credentials.json",
      "&& mkdir -p /home/mate/.claude/rules",
      "&& echo stale-rule > /home/mate/.claude/rules/tokensave.md",
      `&& printf '%s\n' '{"theme":"dark","permissions":{"allow":["mcp__tokensave__*","Read"]},"hooks":{"PreToolUse":[{"matcher":"Read","hooks":[{"type":"command","command":"tokensave hook"}]}]}}' > /home/mate/.claude/settings.json`,
      "&& mkdir -p /home/mate/.local/share/opencode",
      "&& echo opencode-login > /home/mate/.local/share/opencode/auth.json",
      "&& echo opencode-session > /home/mate/.local/share/opencode/session.json",
      "&& echo leftover > /home/mate/.mate-setup-npmrc.AbC123",
      "&& echo ok",
    ]);
    const recreated = onVolume("entrypoint", []);
    const after = onVolume("bash", [
      "grep -q claude-login /home/mate/.claude.json",
      '&& test "$(cat /home/mate/.claude/.credentials.json)" = claude-credentials',
      '&& test "$(cat /home/mate/.local/share/opencode/auth.json)" = opencode-login',
      '&& test "$(cat /home/mate/.local/share/opencode/session.json)" = opencode-session',
      "&& echo data-ok;",
      "test -d /home/mate/.config/opencode && echo homes-ok;",
      "! test -e /home/mate/.mate-setup-npmrc.AbC123 && echo leftover-ok;",
      '! test -e /home/mate/.claude/rules/tokensave.md && ! grep -q tokensave /home/mate/.claude/settings.json && grep -q \'"theme": "dark"\' /home/mate/.claude/settings.json && echo tokensave-clean-ok',
    ]);
    checks.push({
      name: "a recreated container keeps both agents' login and session data",
      ok: seeded.stdout.includes("ok") && after.stdout.includes("data-ok"),
      detail: `${seeded.stderr.trim()}\n${after.stderr.trim()}`,
    });
    checks.push({
      name: "a recreated container restores missing agent home directories in the retained home",
      ok: after.stdout.includes("homes-ok"),
      detail: recreated.stderr.trim().slice(-500),
    });
    checks.push({
      name: "a recreated container removes a leftover generated registry config",
      ok: after.stdout.includes("leftover-ok"),
      detail: after.stdout.trim(),
    });
    checks.push({
      name: "a recreated container removes retired TokenSave integration files from the retained home",
      ok: after.stdout.includes("tokensave-clean-ok"),
      detail: after.stdout.trim(),
    });
  } finally {
    spawnSync(runtime, ["volume", "rm", "--force", volume], { stdio: "ignore" });
  }
  return checks;
}

function report(checks: Check[]): Check[] {
  for (const check of checks) {
    process.stdout.write(`${check.ok ? "ok  " : "FAIL"}  ${check.name}\n`);
    if (!check.ok) process.stdout.write(`      ${check.detail.replace(/\n/g, "\n      ")}\n`);
  }
  return checks;
}

function main(argv: string[]): number {
  const runtime = findContainerRuntime();
  if (runtime === null) {
    process.stderr.write("verify-image: no container runtime found; install podman or docker.\n");
    return 1;
  }

  const inputs = readImageInputs();
  const image = option(argv, "image") ?? `mate-appliance:${inputs.mate.version}`;
  const mateVersion = option(argv, "mate-version") ?? inputs.mate.version;
  const skipStartup = argv.includes("--no-startup");

  const checks = report(
    runChecks(probeFor(runtime, image), {
      mateVersion,
      opencodeVersion: inputs.opencode.version,
      claudeVersion: inputs.claude.version,
      uid: inputs.runtime.uid,
      user: inputs.runtime.user,
    }),
  );

  const scanRoot = fs.mkdtempSync(path.join(os.tmpdir(), "mate-layers-"));
  try {
    checks.push(...report(runLayerScan(runtime, image, scanRoot)));
  } finally {
    fs.rmSync(scanRoot, { recursive: true, force: true });
  }

  const manifest = probeFor(runtime, image)(["cat", inputs.prebuilt_workspace.manifest_file], {
    network: false,
  });
  checks.push(
    ...report([
      {
        name: "the prebuilt workspace records its versions and its target",
        ok: manifest.status === 0 && manifest.stdout.includes(mateVersion),
        detail: manifest.stdout.trim() || manifest.stderr.trim(),
      },
    ]),
  );

  checks.push(...report(runRetainedHomeVolume(runtime, image)));

  if (!skipStartup) {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "mate-verify-"));
    try {
      makeFreshCompanion(root);
      checks.push(...report(runOfflineStartup(runtime, image, root)));
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  }

  let failed = 0;
  for (const check of checks) {
    if (!check.ok) failed += 1;
  }
  process.stdout.write(`\n${checks.length - failed}/${checks.length} checks passed\n`);
  return failed === 0 ? 0 : 1;
}

if (import.meta.main) {
  process.exit(main(process.argv.slice(2)));
}
