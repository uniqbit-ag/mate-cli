import { managedRuntimes } from "../../runtime/agent-runtimes";

/**
 * `mate help` in order, as command paths; plugin and service commands join the last group. The
 * VS Code extension reads `--no-open` and `--json` on the `companion open` line before it prepares
 * a workspace, so that line carries them after its summary.
 */
export const OVERVIEW: readonly { title: string; paths: readonly string[] }[] = [
  {
    title: "Start",
    paths: ["install", "companion setup", "companion link", ...managedRuntimes()],
  },
  {
    title: "Work",
    paths: [
      "companion open",
      "companion sync",
      "working",
      "wrap",
      "unwrap",
      "artifact",
      "workflow",
    ],
  },
  {
    title: "Inspect",
    paths: ["doctor", "studio", "report", "friction", "triage", "companion list"],
  },
  {
    title: "Maintain",
    paths: [
      "update",
      "companion update",
      "config",
      "plugin",
      "vscode",
      "completion",
      "hub",
      "session",
      "mcp",
    ],
  },
  { title: "Capabilities", paths: ["cap openspec"] },
];

export const OVERVIEW_OPTIONS: Readonly<Record<string, string>> = {
  "companion open": "[--no-open] [--json]",
};
