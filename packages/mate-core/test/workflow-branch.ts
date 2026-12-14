import fs from "node:fs";
import path from "node:path";

import { BUILTIN_WORKFLOW_FILE } from "../src/runtime/workflow/declaration";

/** The keys of a workflow's `branch` section. */
export interface BranchSection {
  template?: string;
  kinds?: readonly string[];
  ticket?: "none" | "jira";
}

/**
 * Writes a companion's `.mate/config/workflow.yaml`: the built-in stages with a `branch` section.
 */
export function writeWorkflowBranch(companion: string, branch: BranchSection): void {
  const config = path.join(companion, ".mate", "config");
  fs.mkdirSync(config, { recursive: true });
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
