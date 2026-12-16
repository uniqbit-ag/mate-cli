import type { LinkRefreshResult } from "../../../lib/orchestrator/refresh-working-claude-links";
import { success } from "../../output";
import { print } from "../../print";

export function reportLinkRefresh(results: LinkRefreshResult[]): void {
  for (const result of results) {
    const where = result.repository?.path ?? "the linked Working Repositories";
    if (result.outcome === "written") {
      print.info(success(`Refreshed Claude skill and command links in ${where}`));
    } else if (result.outcome === "current") {
      print.info(success(`Claude links already current in ${where}`));
    } else {
      print.warning(`could not refresh Claude links in ${where}: ${result.error}`);
    }
  }
}
