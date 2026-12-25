import path from "node:path";

import { type Options, readOptions } from "../../options";
import { FRAMEWORK_NAME } from "../../../framework";
import { commandError, success } from "../../output";
import { print } from "../../print";
import { openReportInBrowser } from "../report/delivery";
import { normalizeAuthority, normalizeOrigin, validateStudioToken } from "./access";
import { collectStudioInventory, type StudioInventory } from "./inventory";
import {
  localOnly,
  serveUntilInterrupted,
  startStudioServer,
  STUDIO_HOSTNAME,
  type StudioServerHandle,
  type StudioServerOptions,
} from "./server";
import { STUDIO_PROFILES, type StudioProfile } from "./selection";
import { loadStudioApp, type StudioApp } from "./studio-app";
import { terminalUnsupportedReason } from "./terminal";
import { errorMessage } from "../../../runtime/error-message";

export interface StudioCommandDeps {
  startStudioServer?: typeof startStudioServer;
  serveUntilInterrupted?: typeof serveUntilInterrupted;
  openInBrowser?: (url: string) => Promise<void>;
  collectStudioInventory?: () => Promise<StudioInventory>;
  terminalUnsupportedReason?: () => string | null;
  /** Studio's built application; `null` keeps the server's own views. */
  loadStudioApp?: () => Promise<StudioApp | null>;
  env?: NodeJS.ProcessEnv;
  log?: (message: string) => void;
  warn?: (message: string) => void;
}

const PROFILE_VALUES = STUDIO_PROFILES.join(" or ");

const WRITABLE_NOTE = "--writable is no longer needed: Studio can always save.";

const READ_ONLY_OPTION = "--writable=false";

const READ_ONLY_REFUSAL = `${READ_ONLY_OPTION}: Studio has no read-only mode any more and can always save. Drop the option and guard Studio with an access token, or pass --writable to confirm a --no-token start others can reach`;

const OPEN_STUDIO_REFUSAL =
  "--no-token / MATE_STUDIO_NO_TOKEN lets anyone who reaches this port change and delete companions. Drop it to use an access token, or add --writable to confirm";

const PROXY_WARNING =
  " It can change and delete companions, so do not put it behind a proxy or tunnel.";

export type StudioServeArgs = StudioServerOptions & { port: number; hostname: string };

export type StudioInteractiveArgs = Pick<StudioServerOptions, "terminal" | "detachMinutes">;

function interactiveArgs(options: Options): StudioInteractiveArgs | { error: string } {
  const terminal = options.has("--terminal");
  const detach = options.value("--detach-timeout");
  if (detach !== undefined && (!/^\d+$/.test(detach) || Number(detach) < 1)) {
    return { error: `invalid --detach-timeout value: ${detach} (whole minutes, at least 1)` };
  }
  return {
    ...(terminal ? { terminal: true } : {}),
    ...(detach === undefined ? {} : { detachMinutes: Number(detach) }),
  };
}

export function parseStudioServeArgs(
  argv: string[],
  env: NodeJS.ProcessEnv = {},
): StudioServeArgs | { error: string } {
  const options = readOptions("studio serve", argv);
  if (argv.includes(READ_ONLY_OPTION)) return { error: READ_ONLY_REFUSAL };
  const shared = interactiveArgs(options);
  if ("error" in shared) return shared;

  const portValue = options.value("--port");
  if (portValue === undefined) return { error: "studio serve requires --port" };
  const port = Number(portValue);
  if (!/^\d+$/.test(portValue) || port < 1 || port > 65535) {
    return { error: `invalid --port value: ${portValue}` };
  }
  const profile = options.value("--profile") ?? "standard";
  if (!STUDIO_PROFILES.includes(profile as StudioProfile)) {
    return { error: `invalid --profile value: ${profile} (${PROFILE_VALUES})` };
  }
  const hostname = options.value("--host") ?? STUDIO_HOSTNAME;
  const companion = options.value("--companion");
  const noGit = options.has("--no-git");
  const allowedHosts = options.values("--allowed-host").flatMap(splitHosts);
  let token = options.value("--token");
  let tokenless = options.has("--no-token");
  let publicOrigin = options.value("--public-origin");

  token ??= env.MATE_STUDIO_TOKEN || undefined;
  tokenless ||= ["1", "true"].includes((env.MATE_STUDIO_NO_TOKEN ?? "").trim().toLowerCase());
  if (tokenless && token !== undefined) {
    return {
      error:
        "--no-token / MATE_STUDIO_NO_TOKEN cannot be combined with --token / MATE_STUDIO_TOKEN",
    };
  }
  if (token !== undefined) {
    const weak = validateStudioToken(token);
    if (weak) return { error: `--token / MATE_STUDIO_TOKEN: ${weak}` };
  }
  if (env.MATE_STUDIO_ALLOWED_HOSTS)
    allowedHosts.push(...splitHosts(env.MATE_STUDIO_ALLOWED_HOSTS));
  for (const host of allowedHosts) {
    if (!normalizeAuthority(host)) {
      return { error: `--allowed-host / MATE_STUDIO_ALLOWED_HOSTS: invalid host: ${host}` };
    }
  }
  publicOrigin ??= env.MATE_STUDIO_PUBLIC_ORIGIN || undefined;
  if (publicOrigin !== undefined && !normalizeOrigin(publicOrigin)) {
    return {
      error: `--public-origin / MATE_STUDIO_PUBLIC_ORIGIN: expected http(s)://host[:port], got ${publicOrigin}`,
    };
  }

  const served: StudioServeArgs = {
    port,
    hostname,
    ...shared,
    invocation: "serve",
    profile: profile as StudioProfile,
    ...(token !== undefined ? { token } : {}),
    ...(tokenless ? { tokenless: true } : {}),
    ...(allowedHosts.length > 0 ? { allowedHosts } : {}),
    ...(publicOrigin !== undefined ? { publicOrigin } : {}),
    ...(companion !== undefined ? { launchCompanion: path.resolve(companion) } : {}),
    ...(noGit ? { noGit: true } : {}),
  };
  if (needsConfirmation(served) && !options.has("--writable")) {
    return { error: OPEN_STUDIO_REFUSAL };
  }
  return served;
}

function needsConfirmation(args: StudioServeArgs): boolean {
  return args.tokenless === true && !localOnly(args.hostname, args);
}

function splitHosts(value: string): string[] {
  return value
    .split(",")
    .map((host) => host.trim())
    .filter(Boolean);
}

/**
 * @command mate studio
 * @description Serves a local page over the Companion Repositories
 * registered on this machine — the workflow drawn from each companion's
 * resolved schema with its OpenSpec state on it — and opens the platform
 * browser at it. Runs in the foreground on an operating-system-assigned
 * loopback port and dies with the process: no daemon, no stop command, and no
 * state written anywhere.
 * @remarks Every start can save and is guarded by a per-start access token;
 * `--terminal` adds the agent terminal. Neither invocation resolves a Repository Link, so it runs
 * from any directory.
 */
export async function runStudioCommand(
  argv: string[] = [],
  deps: StudioCommandDeps = {},
): Promise<void> {
  const log = deps.log ?? ((message: string) => print.info(message));
  const warn = deps.warn ?? ((message: string) => print.note(message));

  if (argv[0] === "serve") {
    await runStudioServeCommand(argv.slice(1), deps, log, warn);
    return;
  }

  const options = readOptions("studio", argv);
  const parsed = argv.includes(READ_ONLY_OPTION)
    ? { error: READ_ONLY_REFUSAL }
    : interactiveArgs(options);
  if ("error" in parsed) {
    warn(commandError(parsed.error));
    process.exitCode = 1;
    return;
  }
  if (!terminalAvailable(parsed, deps, warn)) return;
  if (options.has("--writable")) warn(`${FRAMEWORK_NAME}: ${WRITABLE_NOTE}`);

  const start = deps.startStudioServer ?? startStudioServer;
  const serve = deps.serveUntilInterrupted ?? serveUntilInterrupted;
  const open = deps.openInBrowser ?? openReportInBrowser;

  let server;
  try {
    server = start({}, await withStudioApp(parsed, deps));
  } catch (error) {
    warn(commandError(`studio could not bind a port: ${errorMessage(error)}`));
    process.exitCode = 1;
    return;
  }

  log(success("Studio is running"));
  log(server.address);
  log("Press Ctrl+C to stop.");

  try {
    await open(server.address);
  } catch (error) {
    warn(commandError(`studio could not open a browser: ${errorMessage(error)}`));
    warn(`${FRAMEWORK_NAME}: open ${server.address} manually; the server keeps serving.`);
  }

  await serve(server);
}

function terminalAvailable(
  options: Pick<StudioServerOptions, "terminal">,
  deps: StudioCommandDeps,
  warn: (message: string) => void,
): boolean {
  if (!options.terminal) return true;
  const reason = (deps.terminalUnsupportedReason ?? terminalUnsupportedReason)();
  if (!reason) return true;
  warn(commandError(`--terminal ${reason}`));
  process.exitCode = 1;
  return false;
}

async function runStudioServeCommand(
  argv: string[],
  deps: StudioCommandDeps,
  log: (message: string) => void,
  warn: (message: string) => void,
): Promise<void> {
  const parsed = parseStudioServeArgs(argv, deps.env ?? process.env);
  if ("error" in parsed) {
    warn(commandError(parsed.error));
    process.exitCode = 1;
    return;
  }
  if (!terminalAvailable(parsed, deps, warn)) return;
  const confirms = parsed.profile === "appliance" || needsConfirmation(parsed);
  if (readOptions("studio serve", argv).has("--writable") && !confirms) {
    warn(`${FRAMEWORK_NAME}: ${WRITABLE_NOTE}`);
  }

  if (parsed.launchCompanion) {
    const inventory = await (deps.collectStudioInventory ?? collectStudioInventory)();
    if (!inventory.companions.some((companion) => companion.path === parsed.launchCompanion)) {
      warn(
        commandError(
          `--companion ${parsed.launchCompanion} is not a registered Companion Repository`,
        ),
      );
      process.exitCode = 1;
      return;
    }
  }

  const start = deps.startStudioServer ?? startStudioServer;
  const serve = deps.serveUntilInterrupted ?? serveUntilInterrupted;
  let server: StudioServerHandle;
  try {
    server = start({}, await withStudioApp(parsed, deps));
  } catch (error) {
    warn(
      commandError(
        `studio serve could not bind ${parsed.hostname}:${parsed.port}: ${errorMessage(error)}`,
      ),
    );
    process.exitCode = 1;
    return;
  }

  log(server.address);
  if (parsed.token) log("Access token: the value pinned by --token / MATE_STUDIO_TOKEN.");
  if (parsed.tokenless) {
    warn(
      `${FRAMEWORK_NAME}: Studio runs without an access token; anyone who reaches this port has full access.${localOnly(parsed.hostname, parsed) ? PROXY_WARNING : ""}`,
    );
  }
  await serve(server);
}

async function withStudioApp<T extends StudioServerOptions>(
  options: T,
  deps: StudioCommandDeps,
): Promise<T> {
  const app = await (deps.loadStudioApp ?? loadStudioApp)();
  return app ? { ...options, app } : options;
}
