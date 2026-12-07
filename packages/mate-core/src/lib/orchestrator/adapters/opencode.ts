import { spawnSync } from "node:child_process";

const fs = await import("node:fs/promises");
const path = await import("node:path");

import { MATE_ENV } from "../../../runtime/env";
import { SESSION_ORIGIN_ENV } from "../../../runtime/session-registry";
import { mainCheckoutOf } from "../../../runtime/git-layout";
import { OPENCODE_PASSWORD } from "../../../runtime/opencode-server-record";
import { validateGuidanceData } from "../../../runtime/guidance";

import { ensureOpenCodeServer } from "../../opencode-server";
import { validateOpenCodePluginAssets } from "../../package-paths";
import { readOpenCodeConfig } from "../../../tools/setup/providers/opencode-format";
import {
  readAudienceSelection,
  readFrameworkRaw,
  resolveAudience,
} from "../../../tools/setup/dynamic-plugins/audiences";
import { FRAMEWORK_NAME } from "../../../framework";
import type { PrepareResult } from "../session-prepare";
import { LaunchPreflightError } from "../types";
import {
  type AdapterContext,
  LaunchAdapter,
  type PreparedLaunch,
  buildLaunchGuidance,
  prepareFailure,
} from "./base";

/** The Mate plugin is a V2 plugin; an older host rejects it at load time. */
const MIN_OPENCODE_MAJOR = 2;

/**
 * OpenCode 2.x attaches to a shared background service by default; plugins and
 * config load in that server, so the per-launch Mate env never reaches it.
 */
const STANDALONE_FLAG = "--standalone";

/** Mate's own flag: run the TUI as a client of the repository's Mate OpenCode server. */
const BACKGROUND_FLAG = "--bg";

/** Raw `opencode --version` output, or `undefined` when the binary cannot run. */
export type OpenCodeVersionProbe = () => string | undefined;

const probeOpenCodeVersion: OpenCodeVersionProbe = () => {
  const result = spawnSync("opencode", ["--version"], { encoding: "utf8", timeout: 10_000 });
  return result.status === 0 ? result.stdout.trim() : undefined;
};

function parseOpenCodeMajor(output: string | undefined): number | undefined {
  const match = output?.match(/(\d+)\.\d+\.\d+/);
  return match ? Number(match[1]) : undefined;
}

interface OpenCodeInvocation {
  command: string | undefined;
  rest: string[];
  /**
   * The launch runs its own private server, where the plugin loads with this
   * launch's environment: the TUI or `run`, not pointed at a remote server.
   * Every other invocation may start or reach the shared service, which must
   * never receive a guidance payload.
   */
  hostsPrivateServer: boolean;
}

function readInvocation(launchWorkingDirectory: string, args: string[]): OpenCodeInvocation {
  const isTui = args.length === 0 || args[0]?.startsWith("-");
  const [command, ...rest] = isTui ? [launchWorkingDirectory, ...args] : args;
  const hostsServer = isTui || command === "run";
  const choosesRemoteServer = rest.some((arg) => arg === "--server" || arg.startsWith("--server="));
  return { command, rest, hostsPrivateServer: Boolean(hostsServer) && !choosesRemoteServer };
}

/** The server outlives the launch that started it; one launch's origin must not mark its other sessions. */
function withoutSessionOrigin(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const { [SESSION_ORIGIN_ENV]: _origin, ...rest } = env;
  return rest;
}

export class OpenCodeAdapter extends LaunchAdapter {
  readonly toolName = "opencode";
  readonly interactive = true;
  private readonly requiredRuntimeAssets = [path.join(".opencode", "opencode.json")] as const;

  constructor(
    private readonly probeVersion: OpenCodeVersionProbe = probeOpenCodeVersion,
    private readonly ensureServer: typeof ensureOpenCodeServer = ensureOpenCodeServer,
  ) {
    super();
  }

  /**
   * `--bg`: ensure the repository's Mate OpenCode server, built from its main
   * checkout so every worktree shares one server and one stamp, then run the
   * TUI as its client. The guidance goes to the server only; `--server` masks
   * it for the client.
   */
  async prepareLaunch(context: AdapterContext, args: string[]): Promise<PreparedLaunch> {
    if (!args.includes(BACKGROUND_FLAG)) return super.prepareLaunch(context, args);
    const { repository } = context;
    if (!repository) {
      throw new LaunchPreflightError(
        `\`${BACKGROUND_FLAG}\` needs a Working Repository; run \`mate opencode -- ${BACKGROUND_FLAG}\` inside one.`,
      );
    }
    const main = mainCheckoutOf(repository.path);
    const serverContext = {
      ...context,
      repository: { ...repository, path: main },
      launchWorkingDirectory: main,
    };
    const server = await this.ensureServer({
      repositoryId: repository.id,
      cwd: main,
      env: withoutSessionOrigin({
        ...this.environment(serverContext),
        ...this.extendEnvironment(serverContext),
      }),
      version: this.probeVersion(),
    });
    if (server.warning) process.stderr.write(`mate: ${server.warning}\n`);
    const clientArgs = [...args.filter((arg) => arg !== BACKGROUND_FLAG), "--server", server.url];
    const launch = await super.prepareLaunch(context, clientArgs);
    return { ...launch, env: { ...launch.env, [OPENCODE_PASSWORD]: server.password } };
  }

  private validateOpenCodeVersion(): void {
    const output = this.probeVersion();
    const major = parseOpenCodeMajor(output);
    if (major !== undefined && major >= MIN_OPENCODE_MAJOR) return;
    throw new LaunchPreflightError(
      [
        output === undefined
          ? "OpenCode is not installed or `opencode --version` failed."
          : `OpenCode ${output} is not supported.`,
        `Mate requires OpenCode ${MIN_OPENCODE_MAJOR}.x or newer. Upgrade OpenCode and retry.`,
      ].join("\n"),
    );
  }

  async planLaunch(context: AdapterContext, prepared: PrepareResult): Promise<AdapterContext> {
    const selection = readAudienceSelection(process.env);
    const audience =
      selection === null
        ? null
        : resolveAudience(await readFrameworkRaw(context.companionPath), selection);
    if (audience?.ok && audience.active !== null) {
      process.stderr.write(
        `${FRAMEWORK_NAME}: audience "${audience.active}" is active, but OpenCode gets base contributions only; \`${FRAMEWORK_NAME} claude\` adds the audience's MCP servers.\n`,
      );
    }
    return super.planLaunch(context, prepared);
  }

  /** A prepared repository reports its failure as one summary, as it always has. */
  launchFailure(prepared: PrepareResult): unknown {
    return prepared.repositoryId
      ? new LaunchPreflightError(prepareFailure(prepared))
      : super.launchFailure(prepared);
  }

  buildArgs(context: AdapterContext, args: string[]): string[] {
    const { command, rest, hostsPrivateServer } = readInvocation(
      context.launchWorkingDirectory,
      args,
    );
    if (!command) return args;
    const addsStandalone = hostsPrivateServer && !rest.includes(STANDALONE_FLAG);
    return addsStandalone ? [command, STANDALONE_FLAG, ...rest] : [command, ...rest];
  }

  /**
   * No `OPENCODE_CONFIG_DIR` and no config overlay: OpenCode 2.x treats the
   * config dir as a replacement for the user's global one, and everything the
   * overlay carried now lives in the wrapped `.opencode/opencode.json`. An
   * inherited `OPENCODE_CONFIG_DIR` or `OPENCODE_CONFIG_CONTENT` passes through.
   */
  extendEnvironment(context: AdapterContext, args: string[] = []): NodeJS.ProcessEnv {
    const { hostsPrivateServer } = readInvocation(context.launchWorkingDirectory, args);
    return {
      // Built fresh per launch from the live capability config; always set so
      // a stale value inherited from an outer Mate session can never leak in.
      // Masked unless the launch hosts its own server: a payload that reached
      // the shared service would apply this session's guidance to every other.
      [MATE_ENV.guidanceJson]: hostsPrivateServer
        ? JSON.stringify(buildLaunchGuidance(context))
        : "",
    };
  }

  async validateLaunch(context: AdapterContext): Promise<void> {
    this.validateOpenCodeVersion();

    const missingAssets = await Promise.all(
      this.requiredRuntimeAssets.map(async (asset) => {
        const assetPath = path.join(context.companionPath, asset);
        try {
          await fs.access(assetPath);
          return null;
        } catch {
          return assetPath;
        }
      }),
    );
    const missingAsset = missingAssets.find((asset): asset is string => asset !== null);
    if (missingAsset) {
      throw new LaunchPreflightError(
        [
          "OpenCode companion runtime is incomplete.",
          `Missing required runtime asset: ${missingAsset}`,
          "Repair the companion runtime by re-running `mate companion setup` in the companion repository.",
        ].join("\n"),
      );
    }

    /** Asset errors carry their own reinstall hint; only companion errors are repaired by setup. */
    const assetErrors = this.validatePluginAssets();
    const companionErrors = [
      ...(await this.validateConfigReadable(context)),
      ...this.validateGuidance(context),
    ];
    const errors = [...assetErrors, ...companionErrors];
    if (errors.length === 0) return;

    const lines = [
      "OpenCode companion runtime is invalid.",
      ...errors.map((error) => `- ${error}`),
    ];
    if (companionErrors.length > 0) {
      lines.push(
        "Repair the companion runtime by re-running `mate companion setup` in the companion repository or `mate opencode` from the working repository.",
      );
    }
    throw new LaunchPreflightError(lines.join("\n"));
  }

  /** Launch-time sync leaves unparseable user config untouched; OpenCode would fail on it at startup. */
  private async validateConfigReadable(context: AdapterContext): Promise<string[]> {
    const configPath = path.join(context.companionPath, ".opencode", "opencode.json");
    const { present } = await readOpenCodeConfig(configPath);
    return present ? [] : [`Unreadable OpenCode configuration: ${configPath}`];
  }

  private validatePluginAssets(): string[] {
    try {
      validateOpenCodePluginAssets();
      return [];
    } catch (error) {
      return [(error as Error).message];
    }
  }

  // Self-check the guidance payload this launch is about to inject so a
  // broken playbook template fails preflight instead of inside OpenCode.
  private validateGuidance(context: AdapterContext): string[] {
    const built = buildLaunchGuidance(context);
    const { guidance, errors } = validateGuidanceData(built);

    const needsCodebaseExplorationGuidance = context.capabilities.some(
      (capability) => capability.name === "graphify" || capability.name === "tokensave",
    );
    if (needsCodebaseExplorationGuidance && !guidance.codebaseExplorationGuidance.trim()) {
      errors.push("missing injected codebase exploration guidance");
    }

    return errors;
  }
}
