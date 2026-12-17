import { MATE_CLAUDE_PLUGIN_NAME } from "../../../lib/package-paths";
import {
  CLAUDE_PLUGIN_MANIFEST,
  type ClaudePluginDirectoryProblem,
  type ClaudePluginDirectoryReport,
} from "../../../tools/setup/providers/claude-plugin-folders";

/** The Status column's text for each reason a folder is left out. */
const CLAUDE_PLUGIN_PROBLEM_STATUS: Record<ClaudePluginDirectoryProblem, string> = {
  "not-absolute": "not an absolute path",
  "bundled-mate-plugin": "mate's bundled plugin, already loaded",
  "missing-manifest": `missing ${CLAUDE_PLUGIN_MANIFEST}`,
  "mate-plugin-name": `uses mate's plugin name ${MATE_CLAUDE_PLUGIN_NAME}`,
};

export function claudePluginStatus(plugin: ClaudePluginDirectoryReport): string {
  return plugin.problem ? CLAUDE_PLUGIN_PROBLEM_STATUS[plugin.problem] : "present";
}
