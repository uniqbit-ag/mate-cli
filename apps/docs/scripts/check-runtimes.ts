/**
 * Docs drift check: the Supported runtimes table must state every runtime of the Agent Runtime
 * Registry as the registry declares it: label, tier, launch command and feature support, and
 * hold no row for an unregistered runtime. The registry imports nothing, so the check needs no
 * Mate setup.
 */
import { readFileSync } from "node:fs";
import { join, relative } from "node:path";

import {
  AGENT_RUNTIMES,
  RUNTIME_FEATURES,
  type AgentRuntimeDefinition,
  type RuntimeFeature,
} from "../../../packages/mate-core/src/runtime/agent-runtimes.ts";

const root = join(import.meta.dir, "..");
const page = join(root, "content", "docs", "concepts", "agent-runtimes.mdx");

const FEATURE_COLUMNS: Record<RuntimeFeature, string> = {
  studioTerminal: "Studio terminal",
  triage: "Triage",
  sessionList: "Session list",
  usage: "Usage",
};
const COLUMNS = ["Runtime", "Tier", "Launch", ...RUNTIME_FEATURES.map((f) => FEATURE_COLUMNS[f])];

/** The cells the registry implies for one runtime, by column. */
function expectedRow(runtime: AgentRuntimeDefinition): Record<string, string> {
  const features: Partial<Record<string, true>> = runtime.features ?? {};
  return {
    Runtime: `${runtime.label} (\`${runtime.id}\`)`,
    Tier: runtime.tier,
    Launch: runtime.tier === "managed" ? `\`mate ${runtime.id}\`` : "—",
    ...Object.fromEntries(
      RUNTIME_FEATURES.map((feature) => [
        FEATURE_COLUMNS[feature],
        features[feature] ? "yes" : "no",
      ]),
    ),
  };
}

function cells(line: string): string[] {
  return line
    .trim()
    .replace(/^\||\|$/g, "")
    .split("|")
    .map((cell) => cell.trim());
}

/** The first Markdown table whose header names the matrix columns, as rows by column. */
export function matrixRows(text: string): Record<string, string>[] {
  const lines = text.split("\n");
  const header = lines.findIndex((line) => /^\|\s*Runtime\s*\|/.test(line.trim()));
  if (header < 0) throw new Error(`no runtime table in ${relative(root, page)}`);
  const names = cells(lines[header]!);
  if (names.join("|") !== COLUMNS.join("|")) {
    throw new Error(
      `the runtime table's columns are ${names.join(", ")}; expected ${COLUMNS.join(", ")}`,
    );
  }
  const rows: Record<string, string>[] = [];
  for (const line of lines.slice(header + 2)) {
    if (!line.trim().startsWith("|")) break;
    const values = cells(line);
    rows.push(Object.fromEntries(names.map((name, index) => [name, values[index] ?? ""])));
  }
  return rows;
}

/** The runtime id in a Runtime cell, e.g. `claude` in ``Claude (`claude`)``. */
function idOf(cell: string): string {
  return /\(`([^`]+)`\)/.exec(cell)?.[1] ?? cell;
}

/** One problem per missing runtime, differing cell, or unregistered row. */
export function driftProblems(
  rows: readonly Record<string, string>[],
  runtimes: readonly AgentRuntimeDefinition[] = AGENT_RUNTIMES,
): string[] {
  const problems: string[] = [];
  for (const runtime of runtimes) {
    const row = rows.find((candidate) => idOf(candidate.Runtime ?? "") === runtime.id);
    if (!row) {
      problems.push(`${runtime.id}: no row`);
      continue;
    }
    for (const [column, expected] of Object.entries(expectedRow(runtime))) {
      if (row[column] !== expected) {
        problems.push(
          `${runtime.id}: ${column} is "${row[column]}", the registry says "${expected}"`,
        );
      }
    }
  }
  const seen = new Set<string>();
  for (const row of rows) {
    const id = idOf(row.Runtime ?? "");
    if (!runtimes.some((runtime) => runtime.id === id))
      problems.push(`${id}: not a registered runtime`);
    if (seen.has(id)) problems.push(`${id}: more than one row`);
    seen.add(id);
  }
  return problems;
}

if (import.meta.main) {
  const problems = driftProblems(matrixRows(readFileSync(page, "utf8")));
  if (problems.length > 0) {
    console.error(
      `check-runtimes: ${relative(root, page)} disagrees with the Agent Runtime Registry:`,
    );
    for (const problem of problems) console.error(`  ${problem}`);
    process.exit(1);
  }
  console.log(
    `check-runtimes: the runtime table matches all ${AGENT_RUNTIMES.length} registered runtimes`,
  );
}
