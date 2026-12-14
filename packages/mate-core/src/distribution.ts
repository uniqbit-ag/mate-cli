import type { PluginRegistry } from "./tools/setup/registry";

export interface DistributionUpdateConfig {
  /** npm package whose versions are checked and installed by `mate update`. Defaults to `@uniqbit/mate`. */
  packageName?: string;
  /** npm registry used for update checks and downloads. Defaults to public npm. */
  registry?: string;
  /**
   * Refuse to run commands while a newer version is available, instead of
   * only printing a banner. Install-recovery commands (`install`, `update`,
   * `doctor`, `help`, `companion setup|link`) stay available so the user can
   * actually upgrade.
   */
  enforce?: boolean;
}

/** Version and plugin registry of the distribution assembled through `createMate`. */
export interface DistributionConfig {
  runtime: "bun";
  version: string;
  /** Asset directories that override the framework defaults, highest precedence first. */
  assetRoots?: string[];
  /** Optional update source; defaults to `@uniqbit/mate` on public npm. */
  update?: DistributionUpdateConfig;
  /** GitHub repository (`owner/name`) that `mate triage` files issues against; none ends triage with a local report. */
  issueRepository?: string;
  studio?: {
    /**
     * Whose plugin services Studio mounts: every registered companion's (default), or only its own
     * companion's, for a host where other companions' files may be written by untrusted code.
     */
    companionServices?: "registered" | "own";
  };
}

export interface ActiveDistribution {
  config: DistributionConfig;
  registry: PluginRegistry;
}

let active: ActiveDistribution | null = null;
let fallbackFactory: (() => ActiveDistribution) | null = null;

export function setActiveDistribution(distribution: ActiveDistribution): void {
  active = distribution;
}

export function resetActiveDistribution(): void {
  active = null;
}

/**
 * Register a lazily-built fallback used when `createMate` has not run.
 * Test harnesses use this; production bins always call `createMate` first.
 */
export function setFallbackDistribution(factory: (() => ActiveDistribution) | null): void {
  fallbackFactory = factory;
}

export function getActiveDistribution(): ActiveDistribution {
  if (!active && fallbackFactory) {
    active = fallbackFactory();
  }
  if (!active) {
    throw new Error(
      "No active distribution: call createMate({ config, plugins }) before using the framework.",
    );
  }
  return active;
}
