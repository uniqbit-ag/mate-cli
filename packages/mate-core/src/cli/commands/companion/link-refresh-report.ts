import type { LinkRefreshResult } from "../../../lib/orchestrator/refresh-working-claude-links";
import { logger } from "../../logger";

export function reportLinkRefresh(results: LinkRefreshResult[]): void {
  for (const result of results) {
    const where = result.repository?.path ?? "the linked Working Repositories";
    if (result.outcome === "written") {
      logger.success(`Refreshed Claude skill and command links in ${where}`);
    } else if (result.outcome === "current") {
      logger.success(`Claude links already current in ${where}`);
    } else {
      logger.warning(`could not refresh Claude links in ${where}: ${result.error}`);
    }
  }
}
