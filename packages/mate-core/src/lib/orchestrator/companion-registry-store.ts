import path from "node:path";

import { FRAMEWORK_NAME } from "../../framework";
import { withoutLegacyFields } from "./companion-registry-read";
import { migrateRegistryData } from "./migration";
import { YamlFileStore } from "./yaml-file-store";
import { ConfigError, type CompanionRegistryConfig } from "./types";

function getDefaultCompanionRegistryPath(): string {
  return `.${FRAMEWORK_NAME}/config/registry.yaml`;
}

/**
 * The companion's `{ repos }` index at `<companion>/.mate/config/registry.yaml`,
 * not the repo-local registry ({@link RepoLocalRegistryStore}) of the same name.
 */
export class CompanionRegistryStore extends YamlFileStore<CompanionRegistryConfig> {
  constructor(configPath = getDefaultCompanionRegistryPath()) {
    super(path.resolve(configPath));
  }

  override async load(): Promise<CompanionRegistryConfig> {
    await migrateRegistryData(this.configPath);
    const config = await super.load();
    return {
      ...config,
      repos: (config.repos ?? []).map(withoutLegacyFields),
    };
  }

  protected async onMissing(): Promise<CompanionRegistryConfig> {
    throw new ConfigError(
      `Working repo config not found. Please run \`${FRAMEWORK_NAME} companion setup\` to initialize the framework.`,
    );
  }

  static defaultConfig(): CompanionRegistryConfig {
    return { repos: [] };
  }
}
