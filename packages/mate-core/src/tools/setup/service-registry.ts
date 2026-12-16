import { getActiveDistribution } from "../../distribution";
import { FRAMEWORK_NAME } from "../../framework";
import type { Plugin } from "./plugin";
import type { PluginService, ServiceCommand } from "./service";

/** Service API version this core implements. */
export const SERVICE_API_VERSION = 1;

/** Service API versions this core mounts. */
export const SUPPORTED_SERVICE_API_VERSIONS: readonly number[] = [SERVICE_API_VERSION];

const SERVICE_ID = /^[a-z][a-z0-9-]*$/;

function warnOnStderr(message: string): void {
  process.stderr.write(`${FRAMEWORK_NAME}: ${message}\n`);
}

export interface DeclaredService {
  pluginId: string;
  service: PluginService;
}

/**
 * `candidates` in order, leaving out with a warning a service with an unsupported API
 * version, an invalid id or an id an earlier one took.
 */
export function validServices<T extends DeclaredService>(
  candidates: readonly T[],
  warn: (message: string) => void = warnOnStderr,
): T[] {
  const valid: T[] = [];
  for (const candidate of candidates) {
    const { pluginId, service } = candidate;
    if (!SUPPORTED_SERVICE_API_VERSIONS.includes(service.apiVersion)) {
      warn(
        `plugin "${pluginId}" declares service API version ${String(service.apiVersion)}; this CLI supports: ${SUPPORTED_SERVICE_API_VERSIONS.join(", ")}. Its service is not mounted.`,
      );
      continue;
    }
    if (typeof service.id !== "string" || !SERVICE_ID.test(service.id)) {
      warn(`plugin "${pluginId}" declares an invalid service id; its service is not mounted.`);
      continue;
    }
    if (valid.some((existing) => existing.service.id === service.id)) {
      warn(
        `plugin "${pluginId}" declares service "${service.id}", already mounted; first registration wins.`,
      );
      continue;
    }
    valid.push(candidate);
  }
  return valid;
}

/** The services of the registered plugins, in registration order, through {@link validServices}. */
export function registeredServices(
  plugins: readonly Plugin[] = getActiveDistribution().registry.getAll(),
  warn: (message: string) => void = warnOnStderr,
): PluginService[] {
  return validServices(
    plugins.flatMap((plugin) =>
      plugin.service ? [{ pluginId: plugin.id, service: plugin.service }] : [],
    ),
    warn,
  ).map((candidate) => candidate.service);
}

/** The service command named `name`; built-in commands are dispatched before this is asked. */
export function findServiceCommand(
  name: string | undefined,
  services: readonly PluginService[] = registeredServices(),
): ServiceCommand | undefined {
  if (!name) return undefined;
  return services.find((service) => service.command?.name === name)?.command;
}

export interface ServiceCommandForm {
  /** The usage form without the distribution name. */
  syntax: string;
  /** The indented `usage` lines that follow the form. */
  details: string[];
}

/** The usage forms of every service command. */
export function serviceCommandForms(
  commands: readonly ServiceCommand[] = registeredServices(undefined, () => {}).flatMap(
    ({ command }) => (command ? [command] : []),
  ),
): ServiceCommandForm[] {
  return commands.flatMap(({ usage }) => {
    const forms: ServiceCommandForm[] = [];
    for (const line of usage) {
      const form = forms.at(-1);
      if (form && line.startsWith(" ")) form.details.push(line.trim());
      else forms.push({ syntax: line.trim(), details: [] });
    }
    return forms;
  });
}
