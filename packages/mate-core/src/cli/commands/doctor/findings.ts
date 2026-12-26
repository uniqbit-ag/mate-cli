import { MCP_FILE_VERSION } from "../../../lib/mcp-manager/source";
import { claudePluginStatus } from "./claude-plugin-status";
import type { DoctorReport } from "./report";

export interface DoctorFinding {
  level: "problem" | "warning";
  text: string;
}

/** What doctor found, problems first. Exactly the problems make `mate doctor` exit non-zero. */
export function doctorFindings(report: DoctorReport): DoctorFinding[] {
  const problems = [
    ...(report.pluginFailures ?? []).map((entry) => `plugin ${entry.package}: ${entry.reason}`),
    ...(report.claudePluginFailures ?? []).map(
      (entry) => `capability ${entry.capability}: ${entry.reason}`,
    ),
    ...(report.audienceError ? [report.audienceError] : []),
  ];
  return [
    ...problems.map((text): DoctorFinding => ({ level: "problem", text })),
    ...[...setupWarnings(report), ...companionWarnings(report)].map((text): DoctorFinding => ({
      level: "warning",
      text: text.split("\n")[0]!,
    })),
  ];
}

function setupWarnings(report: DoctorReport): string[] {
  const { agy, engineRequirement, piExtension } = report;
  return [
    ...(report.toolInstallations ?? [])
      .filter(({ status }) => status === "missing")
      .map(({ tool }) => `${tool} is missing`),
    ...(piExtension?.status === "missing" ? ["the pi extension is missing"] : []),
    ...(agy?.status === "missing" ? ["Antigravity CLI is missing"] : []),
    ...(agy?.status === "unsupported"
      ? [`Antigravity CLI ${agy.version ?? "of unknown version"} is older than ${agy.minimum}`]
      : []),
    ...(agy?.hooks.status === "missing" ? ["the Antigravity CLI guard hook is missing"] : []),
    ...(report.pluginWarnings ?? []).map((entry) => `plugin ${entry.package}: ${entry.reason}`),
    ...(report.requiredPluginDrift ?? []).map(
      (entry) => `plugin ${entry.pluginId}: ${entry.reason}`,
    ),
    ...(report.claudePlugins ?? [])
      .filter(({ problem }) => problem)
      .map((plugin) => `Claude plugin of ${plugin.capability}: ${claudePluginStatus(plugin)}`),
    ...(report.mcpMissingVariables ?? []).map(
      ({ server, variable }) => `MCP server ${server} needs the variable ${variable}`,
    ),
    ...(engineRequirement && !engineRequirement.ok ? [engineRequirement.detail] : []),
  ];
}

function companionWarnings(report: DoctorReport): string[] {
  const { checkout, multipleCompanions } = report;
  return [
    ...(report.policyError ? [report.policyError] : []),
    ...(report.mcpLegacyLocation === "legacy"
      ? [
          "framework.yaml still declares mcpManager; the next Studio save or `mate companion setup` moves it to mcp.yaml",
        ]
      : []),
    ...(report.mcpLegacyLocation === "both"
      ? [
          "framework.yaml still declares mcpManager beside mcp.yaml; keep mcp.yaml and remove mcpManager from framework.yaml",
        ]
      : []),
    ...(report.mcpLegacyLocation === "unpinned"
      ? [
          `engines.mate in framework.yaml admits mate older than ${MCP_FILE_VERSION}, which ignores mcp.yaml; run \`mate companion setup\` to raise it`,
        ]
      : []),
    ...report.resolutionFailures.map((entry) => `${entry.companionPath}: ${entry.message}`),
    ...(multipleCompanions.length > 1
      ? [`this repository is linked from ${multipleCompanions.length} companions`]
      : []),
    ...(report.hub?.members ?? [])
      .filter(
        ({ exists, commitStatus }) => !exists || ["missing", "drifted"].includes(commitStatus),
      )
      .map(
        ({ id, exists, commitStatus }) =>
          `hub member ${id} is ${exists ? commitStatus : "missing"}`,
      ),
    ...(checkout?.role === "not-recognized"
      ? [`${checkout.root} is no Checkout of its clone. Run \`git worktree repair\` there.`]
      : []),
    ...(checkout?.servingWrapWarning ? [checkout.servingWrapWarning] : []),
    ...[
      ...(report.openspecRuleWarnings ?? []),
      ...(report.companionInstructionWarnings ?? []),
      ...(report.retiredToolWarnings ?? []),
    ].map(({ message }) => message),
  ];
}
