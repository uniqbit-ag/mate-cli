import fs from "node:fs/promises";
import path from "node:path";
import { stringify } from "yaml";

import { defaultConfig } from "../src/lib/orchestrator/config-store";
import { frameworkConfigPath } from "../src/runtime/framework";

/** The settings file of a set-up companion: the default selections with OpenSpec. */
export async function writeCompanionSettings(companionPath: string): Promise<void> {
  const config = defaultConfig();
  const file = frameworkConfigPath(companionPath);
  await fs.mkdir(path.dirname(file), { recursive: true });
  await fs.writeFile(
    file,
    stringify({
      ...config,
      capabilities: [
        { name: "openspec" },
        ...(config.capabilities ?? []).filter((capability) => capability.name !== "openspec"),
      ],
    }),
  );
}
