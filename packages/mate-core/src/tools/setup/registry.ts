import type { PluginOrigin } from "./dynamic-plugins/paths";
import type { Plugin, PluginPolicy, PluginRegistration } from "./plugin";

export interface NormalizedRegistration {
  plugin: Plugin;
  policy: PluginPolicy;
  /** Absent for compiled-in plugins. */
  origin?: PluginOrigin;
}

export function normalizeRegistration(entry: PluginRegistration): NormalizedRegistration {
  if ("plugin" in entry && "policy" in entry) {
    return entry.origin
      ? { plugin: entry.plugin, policy: entry.policy, origin: entry.origin }
      : { plugin: entry.plugin, policy: entry.policy };
  }
  return { plugin: entry, policy: entry.defaultSelected ? "default" : "optional" };
}

export class PluginRegistry {
  private readonly entries: NormalizedRegistration[];

  constructor(initialEntries: PluginRegistration[]) {
    this.entries = initialEntries.map(normalizeRegistration);
  }

  register(entry: PluginRegistration): this {
    this.entries.push(normalizeRegistration(entry));
    return this;
  }

  getAll(): Plugin[] {
    return this.entries.map((entry) => entry.plugin);
  }

  getEntries(): NormalizedRegistration[] {
    return this.entries.map((entry) => ({ ...entry }));
  }

  /** Compiled-in, base and local registrations: all a persisted pass may render. */
  baseEntries(): NormalizedRegistration[] {
    return this.getEntries().filter((entry) => entry.origin?.kind !== "audience");
  }

  basePlugins(): Plugin[] {
    return this.baseEntries().map((entry) => entry.plugin);
  }

  audienceEntries(name: string): NormalizedRegistration[] {
    return this.getEntries().filter(
      (entry) => entry.origin?.kind === "audience" && entry.origin.name === name,
    );
  }

  getPolicy(pluginId: string): PluginPolicy | undefined {
    return this.entries.find((entry) => entry.plugin.id === pluginId)?.policy;
  }
}
