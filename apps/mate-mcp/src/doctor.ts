import { existsSync } from "node:fs";

import { loadMcpConfig } from "./config";
import {
  describeProblem,
  readCredentials,
  type ClientProblem,
  type ForgeProblem,
} from "./credentials";

export interface McpDoctorReport {
  configPath: string;
  exists: boolean;
  /** The config's load error; checks are skipped when it is set. */
  error?: string;
  forges?: ForgeProblem[];
  /** Present only for `transport: http`. */
  clients?: ClientProblem[];
}

export async function collectDoctorReport(
  configPath: string,
  env: Record<string, string | undefined>,
): Promise<McpDoctorReport> {
  if (!existsSync(configPath)) return { configPath, exists: false };
  const loaded = await loadMcpConfig(configPath);
  if (!loaded.ok) return { configPath, exists: true, error: loaded.error };
  const credentials = await readCredentials(loaded.config, env);
  const problems = credentials.status === "refused" ? credentials.problems : [];
  return {
    configPath,
    exists: true,
    forges: problems.filter((problem): problem is ForgeProblem => "forge" in problem),
    ...(loaded.config.server.transport === "http"
      ? {
          clients: problems.filter((problem): problem is ClientProblem => "client" in problem),
        }
      : {}),
  };
}

function renderText(report: McpDoctorReport): string {
  if (!report.exists) return `${report.configPath} does not exist; nothing to check.`;
  if (report.error) return report.error;
  const problems = [...(report.forges ?? []), ...(report.clients ?? [])];
  if (problems.length === 0) return `Every credential ${report.configPath} names is ready.`;
  return `${report.configPath} stops mate-mcp serve:\n${problems.map((problem) => `  ${describeProblem(problem)}`).join("\n")}`;
}

/** Exits non-zero when the config does not load or a credential has a problem. */
export async function runDoctor(
  configPath: string,
  options: { json: boolean; env: Record<string, string | undefined> },
): Promise<void> {
  const report = await collectDoctorReport(configPath, options.env);
  process.stdout.write(`${options.json ? JSON.stringify(report, null, 2) : renderText(report)}\n`);
  const problems = (report.forges?.length ?? 0) + (report.clients?.length ?? 0);
  if (report.error || problems > 0) process.exitCode = 1;
}
