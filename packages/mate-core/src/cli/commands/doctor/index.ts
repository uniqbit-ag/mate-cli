import { writeJsonStdout } from "../../write-json-stdout";
import { createStartupProgress } from "../../../lib/components/startup-progress";
import { logger } from "../../logger";
import { type DoctorDeps, collectDoctorReport } from "./collect";
import { renderHumanReport } from "./render";
import type { DoctorReport } from "./report";

export { collectDoctorReport, doctorAgyDeps } from "./collect";
export { doctorFindings } from "./findings";
export type { DoctorReport } from "./report";

/** One step: the checks run concurrently, so finer steps would finish in arbitrary order. */
async function collectWithProgress(deps: DoctorDeps): Promise<DoctorReport> {
  const progress = (deps.createProgress ?? createStartupProgress)("Checking setup");
  try {
    return await progress.step("checks", "Running checks", () => collectDoctorReport(deps));
  } finally {
    progress.stop();
  }
}

/**
 * @command mate doctor
 * @description Reports the current directory's root kind — `working` (linked
 * working repository), `companion`, `hub`, or `core` (not linked) — with
 * kind-specific diagnostics: policy and capabilities for working repos,
 * capabilities and tool checks for companions, member health for hubs.
 * Declared plugins of the effective set (base plus the `MATE_AUDIENCE`
 * audience) are verified strictly (installed, loadable); any failure is named
 * on stderr and exits non-zero, as is an undeclared `MATE_AUDIENCE` or a
 * Capability whose runtime contributions fail to load.
 * `--json` emits the same report as one JSON document. `--frozen-plugins`
 * ignores local plugins, for appliance startup verification.
 */
export async function runDoctorCommand(argv: string[] = [], deps: DoctorDeps = {}): Promise<void> {
  const json = argv.includes("--json");
  const checkDeps = { ...deps, committedPluginsOnly: argv.includes("--frozen-plugins") };
  const report = json ? await collectDoctorReport(checkDeps) : await collectWithProgress(checkDeps);
  if (json) await writeJsonStdout(report);
  else renderHumanReport(report);

  const failures = report.pluginFailures ?? [];
  for (const entry of failures) {
    logger.error(`plugin ${entry.package}: ${entry.reason}`);
  }
  for (const entry of report.claudePluginFailures ?? []) {
    logger.fail(`capability ${entry.capability}: ${entry.reason}`);
  }
  if (report.audienceError) {
    logger.fail(report.audienceError);
  }
  if (failures.length > 0) process.exitCode = 1;
}
