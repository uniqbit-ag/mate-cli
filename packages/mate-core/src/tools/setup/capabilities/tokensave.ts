import { spawnSync } from "node:child_process";
import { constants as fsConstants } from "node:fs";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { parse as parseJsonc } from "jsonc-parser";

import { isDeclinedByMember, readMemberChoices } from "../../../lib/member-choices";
import {
  readToolManifest,
  toolNotice,
  toolVersion,
  warnOnVersionDrift,
} from "../../../lib/tool-manifest";
import { resolveSecretPolicy } from "../../../runtime/policy";
import { DEFAULT_SECRET_DENY_PATTERNS, type SecretPolicy } from "../../../runtime/secret-patterns";
import type { InstallRequirement } from "../install-contract";
import type { CapabilityPlugin, RuntimeContributionsByRuntime } from "../plugin";
import { isCommandOnPath, resolveCommandOnPath, runCommand, runShellCommand } from "../utils";
import { addExcludeLine } from "../working-repo-local-state";
import { TOKENSAVE_CLAUDE_MD_MARKER } from "./tokensave-shared";
export { TOKENSAVE_WORKING_REPO_EXCLUDE_ENTRIES } from "./tokensave-shared";

export const TOKENSAVE_SUPPORTED_AGENTS = new Set(["claude", "opencode"]);
export const TOKENSAVE_STORE_DIR = ".tokensave";
export const TOKENSAVE_STORE_CONFIG_FILE = "config.json";
/** The index itself: `tokensave sync` refuses a store without it. */
const TOKENSAVE_STORE_DATABASE_FILE = "tokensave.db";
export const TOKENSAVE_MIN_RUST_VERSION = tokensaveMinRustVersion();
/** Single-graph posture Mate owns in the per-project store config; every other key is left as found. */
const TOKENSAVE_OWNED_POSTURE = { auto_track: false, suppress_scope_warning: true } as const;
const TOKENSAVE_BRANCH_META_FILE = "branch-meta.json";
const TOKENSAVE_DISABLED_BRANCH_META_FILE = "branch-meta.json.mate-disabled";
const TOKENSAVE_STORE_EXCLUDE_ENTRY = `${TOKENSAVE_STORE_DIR}/`;
const TOKENSAVE_BREW_INSTALL_CMD = "brew install aovestdipaperino/tap/tokensave";
const TOKENSAVE_VERSION = toolVersion("tokensave");
const TOKENSAVE_CARGO_INSTALL_CMD = `cargo install --locked tokensave --version ${TOKENSAVE_VERSION}`;
const TOKENSAVE_SCOOP_INSTALL_CMD =
  "scoop bucket add tokensave https://github.com/aovestdipaperino/scoop-bucket && scoop install tokensave";

export interface TokensaveRunResult {
  ok: boolean;
  stderr: string;
  stdout: string;
}

export const tokensaveDeps = {
  run(args: string[], cwd: string): TokensaveRunResult {
    // env is passed explicitly: bun's spawnSync otherwise resolves the binary
    // against the process's original PATH, ignoring in-process PATH changes
    // (which test stubs and shell-integration wrappers rely on).
    const result = spawnSync("tokensave", args, {
      cwd,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
      env: process.env,
    });
    return {
      ok: result.status === 0 && !result.error,
      stderr: result.stderr ?? "",
      stdout: result.stdout ?? "",
    };
  },
  isCommandOnPath(command: string, pathValue: string): boolean {
    return isCommandOnPath(command, pathValue);
  },
  async runCommand(command: string, args: string[]): Promise<void> {
    await runCommand(command, args);
  },
  async runShellCommand(command: string): Promise<void> {
    await runShellCommand(command);
  },
  rustcVersion(): TokensaveRunResult {
    const result = spawnSync("rustc", ["--version"], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
      env: process.env,
      timeout: 5_000,
    });
    return {
      ok: result.status === 0 && !result.error,
      stderr: result.stderr ?? "",
      stdout: result.stdout ?? "",
    };
  },
  platform(): NodeJS.Platform {
    return process.platform;
  },
  pathValue(): string {
    return process.env.PATH ?? "";
  },
  homeDir(): string {
    return os.homedir();
  },
  env(name: string): string | undefined {
    return process.env[name];
  },
  readMemberChoices,
};

async function cleanupRepoLocalTokensaveArtifacts(repoPath: string): Promise<void> {
  const claudeMdPath = path.join(repoPath, "CLAUDE.md");
  try {
    const content = await fs.readFile(claudeMdPath, "utf8");
    const idx = content.indexOf(TOKENSAVE_CLAUDE_MD_MARKER);
    if (idx !== -1) {
      const before = content.slice(0, idx).replace(/\s+$/, "");
      if (before.length > 0) {
        await fs.writeFile(claudeMdPath, before + "\n", "utf8");
      } else {
        await fs.unlink(claudeMdPath);
      }
    }
  } catch {
    /* not present */
  }

  for (const basename of ["CLAUDE.md", "AGENTS.md", ".mcp.json", "opencode.json"]) {
    const bakPath = path.join(repoPath, `${basename}.bak`);
    try {
      // oxlint-disable-next-line no-await-in-loop -- four small files
      await fs.unlink(bakPath);
    } catch {
      /* not present */
    }
  }
}

/** What `tokensave --version` prints, or null when the binary cannot run. */
function tokensaveVersionOutput(repoPath: string): string | null {
  const result = tokensaveDeps.run(["--version"], repoPath);
  return result.ok ? result.stdout : null;
}

/** Homebrew and Scoop cannot install an older formula, so the warning always names Cargo. */
function warnOnTokensaveDrift(versionOutput: string | null): void {
  warnOnVersionDrift(
    "tokensave",
    versionOutput,
    TOKENSAVE_CARGO_INSTALL_CMD,
    resolveCommandOnPath("tokensave", tokensaveDeps.pathValue()),
  );
}

/**
 * Global agent integration (MCP entry, session hooks, wildcard permission grant, and
 * tokensave's own config bookkeeping) is owned by tokensave's installer — Mate never
 * hand-edits ~/.tokensave/config.toml. Idempotent, so re-running doubles as repair.
 */
function installTokensaveAgentIntegration(agent: string, cwd: string): TokensaveRunResult {
  return tokensaveDeps.run(
    ["install", "--agent", agent, "--git-hook", "no", "--wildcard-permissions"],
    cwd,
  );
}

function installTokensaveAgentIntegrations(providers: string[], cwd: string): void {
  const agents = providers.filter((p) => TOKENSAVE_SUPPORTED_AGENTS.has(p)).toSorted();
  for (const agent of agents) {
    const result = installTokensaveAgentIntegration(agent, cwd);
    if (!result.ok) {
      const detail = result.stderr.trim();
      process.stderr.write(
        `tokensave: \`tokensave install --agent ${agent}\` failed${detail ? `: ${detail}` : ""} - continuing without global ${agent} integration\n`,
      );
    }
  }
}

/** JSONC-tolerant: agent configs may carry comments and trailing commas. */
async function readJsonObject(filePath: string): Promise<Record<string, unknown> | undefined> {
  try {
    const parsed: unknown = parseJsonc(await fs.readFile(filePath, "utf8"), [], {
      allowTrailingComma: true,
    });
    return typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : undefined;
  } catch {
    return undefined;
  }
}

async function fileExists(filePath: string): Promise<boolean> {
  try {
    await fs.access(filePath, fsConstants.F_OK);
    return true;
  } catch {
    return false;
  }
}

/** Claude's global config dir, as tokensave resolves it. */
function claudeConfigDir(): string {
  return tokensaveDeps.env("CLAUDE_CONFIG_DIR") || path.join(tokensaveDeps.homeDir(), ".claude");
}

/** OpenCode's global config dir, as tokensave resolves it. */
function opencodeConfigDir(): string {
  const xdg = tokensaveDeps.env("XDG_CONFIG_HOME");
  return path.join(xdg || path.join(tokensaveDeps.homeDir(), ".config"), "opencode");
}

/**
 * Read-only probe of the global files `tokensave install --agent <agent>` writes.
 * tokensave's own permission check reads only these global files, never the
 * companion-scoped settings Mate loads via `--settings`.
 */
export async function isTokensaveAgentIntegrated(agent: string): Promise<boolean> {
  if (agent === "claude") {
    const configDir = claudeConfigDir();
    const settings = await readJsonObject(path.join(configDir, "settings.json"));
    const allow = (settings?.permissions as { allow?: unknown } | undefined)?.allow;
    return (
      Array.isArray(allow) &&
      allow.includes("mcp__tokensave__*") &&
      (await fileExists(path.join(configDir, "rules", "tokensave.md")))
    );
  }
  if (agent === "opencode") {
    const configDir = opencodeConfigDir();
    const config = await readJsonObject(path.join(configDir, "opencode.json"));
    /**
     * `tokensave install` writes the flat `mcp.<name>` entry, which OpenCode 2.x
     * still loads; `mcp.servers.<name>` is the 2.x-native spelling.
     */
    const mcp = config?.mcp as
      | (Record<string, unknown> & { servers?: Record<string, unknown> })
      | undefined;
    return (
      (mcp?.tokensave !== undefined || mcp?.servers?.tokensave !== undefined) &&
      ((await fileExists(path.join(configDir, "tokensave.md"))) ||
        (await hasOpencodeRulesBlock(path.join(configDir, "AGENTS.md"))))
    );
  }
  return true;
}

/** TokenSave 7.17 writes its OpenCode rules into `AGENTS.md` instead of `tokensave.md`. */
async function hasOpencodeRulesBlock(agentsFile: string): Promise<boolean> {
  const text = await fs.readFile(agentsFile, "utf8").catch(() => "");
  return text.includes("tokensave rules begin (agent: opencode");
}

/** `rust_version` of the pinned TokenSave entry in the tool manifest. */
function tokensaveMinRustVersion(): string {
  const value = readToolManifest().tools.tokensave?.rust_version;
  if (typeof value !== "string")
    throw new Error("tool manifest names no rust_version for tokensave");
  return value;
}

function getCargoRustVersionError(): string | undefined {
  const result = tokensaveDeps.rustcVersion();
  const version = `${result.stdout}\n${result.stderr}`.match(/\brustc\s+(\d+)\.(\d+)\.(\d+)/);
  if (!result.ok || !version) {
    return `TokenSave requires Rust ${TOKENSAVE_MIN_RUST_VERSION} or newer. Install or upgrade Rust via https://rustup.rs.`;
  }

  const installed = version.slice(1, 4).map(Number);
  const minimum = TOKENSAVE_MIN_RUST_VERSION.split(".").map(Number);
  const firstDifference = installed.findIndex((part, index) => part !== minimum[index]);
  if (firstDifference !== -1 && installed[firstDifference] < minimum[firstDifference]) {
    return `TokenSave requires Rust ${TOKENSAVE_MIN_RUST_VERSION} or newer, but rustc ${version[1]}.${version[2]}.${version[3]} is installed. Upgrade Rust via https://rustup.rs.`;
  }
  return undefined;
}

function getTokensaveInstallPlan(): { command: string; run: () => Promise<void> } | undefined {
  const pathValue = tokensaveDeps.pathValue();
  const platform = tokensaveDeps.platform();
  // Homebrew and Scoop install the latest release, not the pinned one.
  let latest: { command: string; run: () => Promise<void> } | undefined;
  if (platform === "darwin" && tokensaveDeps.isCommandOnPath("brew", pathValue)) {
    latest = {
      command: TOKENSAVE_BREW_INSTALL_CMD,
      run: () => tokensaveDeps.runCommand("brew", ["install", "aovestdipaperino/tap/tokensave"]),
    };
  } else if (platform === "win32" && tokensaveDeps.isCommandOnPath("scoop", pathValue)) {
    latest = {
      command: TOKENSAVE_SCOOP_INSTALL_CMD,
      run: () => tokensaveDeps.runShellCommand(TOKENSAVE_SCOOP_INSTALL_CMD),
    };
  }
  if (!tokensaveDeps.isCommandOnPath("cargo", pathValue)) return latest;

  return {
    command: TOKENSAVE_CARGO_INSTALL_CMD,
    run: async () => {
      // Probed here, not while planning: launch preflight builds this plan on every launch,
      // and its fingerprint must not change with the rustc version.
      const rustVersionError = getCargoRustVersionError();
      if (rustVersionError) {
        if (!latest) throw new Error(rustVersionError);
        toolNotice(
          `tokensave: ${rustVersionError} Installing the latest release instead with: ${latest.command}\n`,
        );
        await latest.run();
        return;
      }
      await tokensaveDeps.runCommand("cargo", [
        "install",
        "--locked",
        "tokensave",
        "--version",
        TOKENSAVE_VERSION,
      ]);
    },
  };
}

/** Installs TokenSave when it is missing; returns its `--version` output, or null when unavailable. */
async function installTokensaveIfMissing(repoPath: string): Promise<string | null> {
  const present = tokensaveVersionOutput(repoPath);
  if (present !== null) return present;

  const installPlan = getTokensaveInstallPlan();
  if (!installPlan) {
    process.stderr.write(
      "tokensave binary not found and no supported installer is available on PATH. Install it manually: https://github.com/aovestdipaperino/tokensave\n",
    );
    return null;
  }

  process.stdout.write(`tokensave binary not found. Installing with:\n  ${installPlan.command}\n`);
  try {
    await installPlan.run();
  } catch (error) {
    const detail = error instanceof Error ? `: ${error.message}` : "";
    process.stderr.write(
      `tokensave: install failed${detail} - install manually with \`${installPlan.command}\`\n`,
    );
    return null;
  }

  const installed = tokensaveVersionOutput(repoPath);
  if (installed === null) {
    process.stderr.write(
      "tokensave install completed but the binary is still not available on PATH\n",
    );
  }
  return installed;
}

export async function ensureTokensaveInstalled(repoPath: string): Promise<boolean> {
  return (await installTokensaveIfMissing(repoPath)) !== null;
}

export async function ensureTokensaveStoreExcluded(repoPath: string): Promise<void> {
  await addExcludeLine(repoPath, TOKENSAVE_STORE_EXCLUDE_ENTRY);
}

/**
 * Deactivates Tokensave's multi-branch mode without deleting branch databases.
 * The metadata is preserved in a Mate-owned backup so the migration is reversible.
 */
async function deactivateTokensaveBranchMetadata(repoPath: string): Promise<void> {
  const storePath = path.join(repoPath, TOKENSAVE_STORE_DIR);
  const branchMetaPath = path.join(storePath, TOKENSAVE_BRANCH_META_FILE);
  const disabledBranchMetaPath = path.join(storePath, TOKENSAVE_DISABLED_BRANCH_META_FILE);

  let branchMeta: string;
  try {
    branchMeta = await fs.readFile(branchMetaPath, "utf8");
  } catch {
    return;
  }

  let removeActiveMetadata = false;
  try {
    await fs.copyFile(branchMetaPath, disabledBranchMetaPath, fsConstants.COPYFILE_EXCL);
    removeActiveMetadata = true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") {
      return;
    }

    try {
      removeActiveMetadata = (await fs.readFile(disabledBranchMetaPath, "utf8")) === branchMeta;
    } catch {
      return;
    }
  }

  if (removeActiveMetadata) {
    await fs.unlink(branchMetaPath).catch(() => {});
  }
}

/**
 * Whether the working repo holds a TokenSave index `tokensave sync` accepts.
 * The database, not the store folder: an empty or half-initialized
 * `.tokensave/` must still get `tokensave init`, or every pass fails on sync.
 */
export async function isTokensaveIndexed(repoPath: string): Promise<boolean> {
  return fileExists(path.join(repoPath, TOKENSAVE_STORE_DIR, TOKENSAVE_STORE_DATABASE_FILE));
}

function secretExclude(pattern: string): string {
  return `**/${pattern.replace(/^\/+/, "")}`;
}

/**
 * Mate owns the excludes derived from the defaults and from the companion's
 * current extra patterns. An extra removed from config is no longer
 * recognizable, so its exclude stays: over-excluding from an index is harmless.
 */
function reconcileSecretExcludes(existing: unknown, secrets: SecretPolicy): string[] {
  const owned = new Set([...DEFAULT_SECRET_DENY_PATTERNS, ...secrets.deny].map(secretExclude));
  const kept = (Array.isArray(existing) ? existing : []).filter(
    (entry): entry is string => typeof entry === "string" && !owned.has(entry),
  );
  const managed = secrets.guardrails ? [...new Set(secrets.deny.map(secretExclude))] : [];
  return [...kept, ...managed];
}

/**
 * Reconciles Mate's single-graph branching posture into the working repo's
 * git-excluded `.tokensave/config.json` and deactivates existing branch
 * metadata. Best-effort by design: the file is created by `tokensave init`,
 * so an absent, unreadable, or unparseable config is left untouched rather
 * than treated as an error. Existing branch databases are never removed.
 *
 * With a secret policy, also reconciles the secret-file excludes: Mate's
 * `**\/<pattern>` entries are appended while guardrails are on and removed
 * when they are off, by exact value, so user-authored excludes keep their
 * place. Without one, `exclude` is left as it is.
 */
export async function ensureTokensaveBranchingPosture(
  repoPath: string,
  secrets?: SecretPolicy,
): Promise<void> {
  const configPath = path.join(repoPath, TOKENSAVE_STORE_DIR, TOKENSAVE_STORE_CONFIG_FILE);

  let raw: string;
  try {
    raw = await fs.readFile(configPath, "utf8");
  } catch {
    return;
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return;
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    return;
  }

  const config = parsed as Record<string, unknown>;
  const next = JSON.stringify(
    {
      ...config,
      ...TOKENSAVE_OWNED_POSTURE,
      ...(secrets ? { exclude: reconcileSecretExcludes(config.exclude, secrets) } : {}),
    },
    null,
    2,
  );
  const serialized = `${next}\n`;
  if (serialized === raw) {
    await deactivateTokensaveBranchMetadata(repoPath);
    return;
  }

  try {
    await fs.writeFile(configPath, serialized, "utf8");
  } catch {
    /** Best-effort: the store config is not Mate's to guarantee. */
  }

  await deactivateTokensaveBranchMetadata(repoPath);
}

async function teardownDriver(repoPath: string, providers: string[]) {
  const agents = providers.filter((p) => TOKENSAVE_SUPPORTED_AGENTS.has(p));
  if (agents.length === 0) return;

  try {
    await fs.rm(path.join(repoPath, TOKENSAVE_STORE_DIR), { recursive: true, force: true });
  } catch {
    // not present
  }

  await cleanupRepoLocalTokensaveArtifacts(repoPath);
}

export function createTokensavePlugin(): CapabilityPlugin {
  return {
    id: "tokensave",
    kind: "capability",
    label: "TokenSave",
    description:
      "Enable TokenSave indexing in the repo and MCP access via companion-managed config.",
    defaultSelected: false,
    isEnabled: (config) => (config.capabilities ?? []).some((c) => c.name === "tokensave"),
    getInstallRequirements: ({ config }) => {
      const plan = getTokensaveInstallPlan();
      return [
        {
          id: "capability:tokensave",
          label: "TokenSave CLI",
          group: "companion",
          source: "TokenSave capability",
          recommendedBy: ["tokensave"],
          command: plan?.command ?? TOKENSAVE_CARGO_INSTALL_CMD,
          fingerprint: `tokensave:${plan?.command ?? "manual"}`,
          detect: () => tokensaveDeps.run(["--version"], process.cwd()).ok,
          install: async () => {
            if (!plan) {
              throw new Error(
                "No supported TokenSave installer is available (install tokensave manually)",
              );
            }
            await plan.run();
          },
          verify: () => tokensaveDeps.run(["--version"], process.cwd()).ok,
          update: async () => warnOnTokensaveDrift(tokensaveVersionOutput(process.cwd())),
        },
        ...(config.allowedAgents ?? [])
          .filter((agent) => TOKENSAVE_SUPPORTED_AGENTS.has(agent))
          .toSorted()
          .map((agent): InstallRequirement => ({
            id: `capability:tokensave:${agent}`,
            label: `TokenSave ${agent} integration`,
            group: "companion",
            source: "TokenSave capability",
            recommendedBy: ["tokensave"],
            command: `tokensave install --agent ${agent} --git-hook no --wildcard-permissions`,
            fingerprint: `tokensave-agent:${agent}`,
            detect: () => isTokensaveAgentIntegrated(agent),
            install: async () => {
              const result = installTokensaveAgentIntegration(agent, process.cwd());
              if (!result.ok) {
                const detail = result.stderr.trim();
                throw new Error(
                  `\`tokensave install --agent ${agent}\` failed${detail ? `: ${detail}` : ""}`,
                );
              }
            },
          })),
      ];
    },
    // MCP access, session hooks, and permission pre-seeds are declared below
    // and reconciled by each runtime's Runtime Surface. The bare `tokensave`
    // command name in the MCP entry is resolved against PATH at spawn time by
    // each provider, so it never pins a since-moved/upgraded binary.
    getRuntimeContributions(): RuntimeContributionsByRuntime {
      const mcpServers = [{ name: "tokensave", command: "tokensave", args: ["serve"] }];
      // Hook commands pin the resolved binary path (hooks run without the
      // launch environment's PATH guarantees). Hooks live in the machine-local
      // settings, so a member who has not installed TokenSave gets none rather
      // than a failing hook on every tool call.
      const tokensaveCommandPath = resolveCommandOnPath("tokensave", process.env.PATH ?? "");
      const hookGroups = !tokensaveCommandPath
        ? []
        : [
            {
              event: "PreToolUse",
              marker: "tokensave",
              group: {
                matcher: "Agent|Grep|Bash",
                hooks: [
                  { type: "command", command: tokensaveCommandPath, args: ["hook-pre-tool-use"] },
                ],
              },
            },
            {
              event: "UserPromptSubmit",
              marker: "tokensave",
              group: {
                hooks: [
                  { type: "command", command: tokensaveCommandPath, args: ["hook-prompt-submit"] },
                ],
              },
            },
            {
              event: "Stop",
              marker: "tokensave",
              group: {
                hooks: [{ type: "command", command: tokensaveCommandPath, args: ["hook-stop"] }],
              },
            },
          ];
      return {
        claude: { mcpServers, hookGroups, permissionEntries: ["mcp__tokensave__*"] },
        opencode: { mcpServers },
      };
    },
    async apply(ctx) {
      // Presence only: make sure the tokensave binary is installed so the graph can be
      // built later. The graph build itself (init/sync) lives in `mate cap index`, never
      // in setup or launch-time sync — keeping launch fast and indexing an explicit step.
      if (ctx.activeProviders.filter((p) => TOKENSAVE_SUPPORTED_AGENTS.has(p)).length === 0) return;

      const targetPath = ctx.repoPath ?? ctx.companionPath;
      // Installing is the member's choice (`mate install`); neither a launch
      // sync nor setup for a member who declined installs TokenSave.
      const mayInstall =
        ctx.mode === "setup" &&
        !(await isDeclinedByMember(
          ctx.companionPath,
          ["tokensave"],
          tokensaveDeps.readMemberChoices,
        ));
      const versionOutput = mayInstall
        ? await installTokensaveIfMissing(targetPath)
        : tokensaveVersionOutput(targetPath);
      if (versionOutput === null) return;
      if (ctx.mode === "setup") warnOnTokensaveDrift(versionOutput);
      await ensureTokensaveBranchingPosture(targetPath, resolveSecretPolicy(ctx.companionPath));
      if (ctx.mode === "setup") {
        installTokensaveAgentIntegrations(ctx.activeProviders, targetPath);
      }
    },
    async teardown(ctx) {
      if (!ctx.repoPath) return;
      await teardownDriver(ctx.repoPath, ctx.activeProviders);
    },
  };
}
