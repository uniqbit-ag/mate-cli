import { FRAMEWORK_NAME } from "../../../framework";
import {
  CLAUDE_PLUGIN_MARKETPLACE,
  type ClaudePluginContributionFailure,
  type ClaudePluginDirectoryReport,
  type ClaudePluginUnpublishedReason,
} from "../../../tools/setup/providers/claude-plugin-folders";
import {
  facts,
  outputStyle,
  problemMark,
  table,
  warningMark,
  type Fact,
  heading,
  success,
} from "../../output";
import { print } from "../../print";
import { claudePluginStatus } from "./claude-plugin-status";
import { type DoctorFinding, doctorFindings } from "./findings";
import type {
  DoctorToolInstallation,
  DoctorHubMember,
  DoctorCheckout,
  DoctorReport,
} from "./report";

const indented = (text: string): string =>
  text
    .split("\n")
    .map((line) => (line === "" ? line : `  ${line}`))
    .join("\n");

const inline = (values: string[], empty: string): string => indented(values.join(", ") || empty);

const messages = (warnings: Array<{ message: string }>): string =>
  warnings.map(({ message }) => indented(message)).join("\n");

function printSection(title: string, body: string): void {
  print.info(heading(title));
  print.info(body);
  print.info();
}

function renderToolInstallations(installations: DoctorToolInstallation[]): string {
  if (installations.length === 0) {
    return indented("No selected capabilities or package managers require command checks.");
  }
  return table(
    ["Tool", "Source", "Status", "Path"],
    installations.map((item) => [
      item.version ? `${item.tool} ${item.version}` : item.tool,
      item.source,
      item.status,
      item.path ?? "",
    ]),
  );
}

function renderHubMembers(members: DoctorHubMember[]): string {
  if (members.length === 0) return indented("No hub members configured.");
  return table(
    ["Member", "Source", "Path", "Exists", "Commit"],
    members.map((member) => [
      member.id,
      member.source,
      member.path,
      member.exists ? "yes" : "no",
      member.commitStatus,
    ]),
  );
}

/** The Plain Sessions column's text for each reason a loadable folder is not published. */
const CLAUDE_PLUGIN_UNPUBLISHED_STATUS: Record<ClaudePluginUnpublishedReason, string> = {
  "foreign-marketplace": `no: ${CLAUDE_PLUGIN_MARKETPLACE} is not mate's and does not list it`,
  "invalid-marketplace-name": "no: its name cannot form a marketplace name",
  "name-conflict": "no: its marketplace name is already in use",
  "missing-marketplace": `no: ${CLAUDE_PLUGIN_MARKETPLACE} could not be written`,
};

function claudePluginPlainSessions(plugin: ClaudePluginDirectoryReport): string {
  if (plugin.marketplace) return `marketplace ${plugin.marketplace}`;
  if (plugin.unpublishedReason) return CLAUDE_PLUGIN_UNPUBLISHED_STATUS[plugin.unpublishedReason];
  return "no";
}

/** A table for each list present, then a note on where plain sessions load them. */
function renderClaudePlugins(
  plugins: ClaudePluginDirectoryReport[] | undefined,
  failures: ClaudePluginContributionFailure[] | undefined,
): string {
  const tables: string[] = [];
  if (plugins) {
    tables.push(
      table(
        ["Capability", "Plugin Folder", "Status", "Plain Sessions"],
        plugins.map((plugin) => [
          plugin.capability,
          plugin.path,
          claudePluginStatus(plugin),
          claudePluginPlainSessions(plugin),
        ]),
      ),
    );
  }
  if (failures) {
    tables.push(
      table(
        ["Capability", "Error"],
        failures.map((failure) => [failure.capability, failure.reason]),
      ),
    );
  }
  return [
    ...tables.flatMap((rendered) => [rendered, ""]),
    `\`${FRAMEWORK_NAME} claude\` loads every present plugin. Plain \`claude\` sessions load one with a marketplace, and only in a wrapped repository that Claude Code trusts.`,
  ].join("\n");
}

const CHECKOUT_ROLES: Record<DoctorCheckout["role"], (checkout: DoctorCheckout) => string> = {
  registered: ({ repositoryId }) => `the Registered Checkout of ${repositoryId}`,
  other: ({ repositoryId }) => `another Checkout of ${repositoryId}, adopted from its entry`,
  "not-recognized": () => "a linked worktree its clone no longer recognizes",
};

function renderCheckout(checkout: DoctorCheckout): string {
  const lines = [
    facts([
      ["Checkout", checkout.root],
      ["Role", CHECKOUT_ROLES[checkout.role](checkout)],
      ["Registered Checkout", checkout.registeredCheckout ?? "none"],
      ["Serving Claude Wrap", checkout.servingClaudeWrap],
    ]),
  ];
  if (checkout.role === "not-recognized") {
    lines.push(
      "",
      `Its record in the shared Git folder names another folder, so ${FRAMEWORK_NAME} treats it as no Checkout of the clone. Run \`git worktree repair\` in ${checkout.root}.`,
    );
  }
  if (checkout.servingWrapWarning) {
    lines.push("", `  ${warningMark(outputStyle(process.stdout))}  ${checkout.servingWrapWarning}`);
  }
  return lines.join("\n");
}

const counted = (count: number, noun: string): string =>
  `${count} ${noun}${count === 1 ? "" : "s"}`;

/** Counts every finding but lists only warnings: the command names each problem on stderr. */
function printVerdict(findings: DoctorFinding[]): void {
  if (findings.length === 0) {
    print.info(success("No problems found"));
    return;
  }
  const problems = findings.filter(({ level }) => level === "problem").length;
  const warnings = findings.length - problems;
  print.info((style) =>
    [
      ...(problems > 0 ? [problemMark(style, counted(problems, "problem"))] : []),
      ...(warnings > 0 ? [warningMark(style, counted(warnings, "warning"))] : []),
    ].join(", "),
  );
  for (const { level, text } of findings) {
    if (level === "warning") print.info((style) => `  ${warningMark(style)}  ${text}`);
  }
}

export function renderHumanReport(report: DoctorReport): void {
  printVerdict(doctorFindings(report));
  print.info();
  printSection(
    "Context",
    facts([
      ["State", report.kind],
      ["Current Working Directory", report.cwd],
      ["Companion Path", report.companionPath ?? "none"],
      ["Repository ID", report.repositoryId ?? "none"],
    ]),
  );

  if (report.multipleCompanions.length > 1) {
    printSection(
      "Multiple Companions",
      [
        "This working repo is linked from multiple companions. The Companion Path above",
        "was picked arbitrarily (first registered); commands that don't prompt for a",
        "choice will use it too. Set MATE_ARTIFACT_PATH (and MATE_REPO_ID) to pin one.",
        "",
        table(
          ["Companion Path", "Repository ID"],
          report.multipleCompanions.map((match) => [match.companionPath, match.repositoryId]),
        ),
      ].join("\n"),
    );
  }

  if (report.policy) {
    printSection(
      "Allowed Agents",
      inline(report.policy.allowedAgents, "No allowed agents configured."),
    );
  }
  if (report.policyError) printSection("Policy", indented(report.policyError));
  if (report.capabilities)
    printSection("Capabilities", inline(report.capabilities, "No capabilities configured."));
  if (report.toolInstallations) {
    printSection("Tool Installations", renderToolInstallations(report.toolInstallations));
  }
  if (report.piExtension) {
    printSection(
      "pi Extension",
      facts([
        ["Status", report.piExtension.status],
        ["Path", report.piExtension.path],
        ...(report.piExtension.detail ? [["Detail", report.piExtension.detail] as Fact] : []),
      ]),
    );
  }
  if (report.agy) {
    printSection(
      "Antigravity CLI",
      facts([
        ["Status", report.agy.status],
        ["Version", report.agy.version ?? "-"],
        ["Minimum", report.agy.minimum],
        ["Guard hook", `${report.agy.hooks.status} (${report.agy.hooks.path})`],
        ...(report.agy.hooks.detail ? [["Detail", report.agy.hooks.detail] as Fact] : []),
      ]),
    );
  }
  if (report.audiences) {
    printSection(
      "Audiences",
      facts([
        ["Declared", report.audiences.declared.join(", ") || "none"],
        ["Active", report.audiences.active ?? "none"],
      ]),
    );
  }
  if (report.mcpMissingVariables) {
    printSection(
      "MCP Server Variables",
      table(
        ["Server", "Missing variable"],
        report.mcpMissingVariables.map((entry) => [entry.server, entry.variable]),
      ),
    );
  }
  if (report.hub) printSection("Hub Members", renderHubMembers(report.hub.members));
  // Companions with no drift produce no section at all: required plugins are
  // silent when healthy.
  if (report.requiredPluginDrift && report.requiredPluginDrift.length > 0) {
    printSection(
      "Required Plugin Drift",
      table(
        ["Plugin", "Kind", "Issue"],
        report.requiredPluginDrift.map((entry) => [entry.pluginId, entry.kind, entry.reason]),
      ),
    );
  }
  if (report.pluginFailures && report.pluginFailures.length > 0) {
    printSection(
      "Declared Plugins",
      table(
        ["Plugin", "Issue"],
        report.pluginFailures.map((failure) => [failure.package, failure.reason]),
      ),
    );
  }
  if (report.engineRequirement) {
    printSection("Version Requirement", indented(report.engineRequirement.detail));
  }
  if (report.claudePlugins || report.claudePluginFailures) {
    printSection(
      "Claude Plugins",
      renderClaudePlugins(report.claudePlugins, report.claudePluginFailures),
    );
  }
  if (report.openspecRuleWarnings) {
    printSection("OpenSpec Config", messages(report.openspecRuleWarnings));
  }
  if (report.companionInstructionWarnings) {
    printSection("Companion Instructions", messages(report.companionInstructionWarnings));
  }

  if (report.umbrella) {
    printSection(
      "Umbrella",
      table(
        ["Checkout", "Repository", "Status"],
        report.umbrella.children.map((child) => [
          child.path,
          child.repository ?? "-",
          child.status,
        ]),
      ),
    );
  }

  if (report.checkout) printSection("Checkout", renderCheckout(report.checkout));

  if (report.friction) {
    const { days, events, top } = report.friction;
    const rows: Fact[] = [
      [`Events, last ${days} days`, String(events)],
      ["Most frequent", top ? `${top.fingerprint} (${top.events})` : "none"],
    ];
    if (top) rows.push(["Next action", `${FRAMEWORK_NAME} triage`]);
    printSection("Friction", facts(rows));
  }

  if (report.retiredToolWarnings && report.retiredToolWarnings.length > 0) {
    printSection("Retired Capabilities", messages(report.retiredToolWarnings));
  }

  printSection(
    "Resolution Failures",
    report.resolutionFailures.length > 0
      ? table(
          ["Companion Path", "Error"],
          report.resolutionFailures.map((failure) => [failure.companionPath, failure.message]),
        )
      : indented("No companion resolution failures encountered."),
  );
}
