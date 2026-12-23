import fs from "node:fs";
import path from "node:path";

import { parse, stringify } from "yaml";

import {
  BUILTIN_WORKFLOW_FILE,
  WORKFLOW_BRANCH_VERSION,
} from "../src/runtime/workflow/declaration";

export interface BranchSection {
  template?: string;
  kinds?: readonly string[];
  ticket?: "none" | "jira";
  protected?: readonly string[];
}

/**
 * Writes a companion's `.mate/config/workflow.yaml`: the built-in stages with a `branch` section,
 * and the `engines.mate` floor it needs into its `framework.yaml`.
 */
export function writeWorkflowBranch(companion: string, branch: BranchSection): void {
  const config = path.join(companion, ".mate", "config");
  fs.mkdirSync(config, { recursive: true });
  const framework = path.join(config, "framework.yaml");
  const settings = fs.existsSync(framework) ? parse(fs.readFileSync(framework, "utf8")) : {};
  fs.writeFileSync(
    framework,
    stringify({ ...settings, engines: { mate: `>=${WORKFLOW_BRANCH_VERSION}` } }),
  );
  const lines = Object.entries(branch)
    .filter(([, value]) => value !== undefined)
    .map(([key, value]) => `  ${key}: ${JSON.stringify(value)}\n`)
    .join("");
  fs.writeFileSync(
    path.join(config, "workflow.yaml"),
    fs
      .readFileSync(BUILTIN_WORKFLOW_FILE, "utf8")
      .replace("version: 1\n", `version: 1\nbranch:\n${lines}`),
  );
}
