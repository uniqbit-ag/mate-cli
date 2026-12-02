import { FRAMEWORK_NAME } from "../../../framework";
import type { LinkRefreshResult } from "../../../lib/orchestrator/refresh-working-claude-links";

export function reportLinkRefresh(
  results: LinkRefreshResult[],
  options: { omitCurrent?: boolean } = {},
): void {
  for (const result of results) {
    const where = result.repository?.path ?? "the linked Working Repositories";
    if (result.outcome === "written") {
      process.stdout.write(
        `${FRAMEWORK_NAME}: refreshed Claude skill and command links in ${where}.\n`,
      );
    } else if (result.outcome === "current") {
      if (!options.omitCurrent) {
        process.stdout.write(`${FRAMEWORK_NAME}: Claude links already current in ${where}.\n`);
      }
    } else {
      process.stderr.write(
        `${FRAMEWORK_NAME}: warning: could not refresh Claude links in ${where}: ${result.error}\n`,
      );
    }
  }
}
