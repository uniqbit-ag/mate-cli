import type { LinkRefreshResult } from "../../../lib/orchestrator/refresh-working-claude-links";
import { success, warning } from "../../output";

export function reportLinkRefresh(results: LinkRefreshResult[]): void {
  for (const result of results) {
    const where = result.repository?.path ?? "the linked Working Repositories";
    if (result.outcome === "written") {
      process.stdout.write(`${success(`Refreshed Claude skill and command links in ${where}`)}\n`);
    } else if (result.outcome === "current") {
      process.stdout.write(`${success(`Claude links already current in ${where}`)}\n`);
    } else {
      process.stderr.write(
        `${warning(`could not refresh Claude links in ${where}: ${result.error}`)}\n`,
      );
    }
  }
}
