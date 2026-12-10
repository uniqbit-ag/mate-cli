import type { StudioChange, StudioCompanionPayload } from "../src/cli/commands/studio/payload";

export function emptyStudioPayload(
  companionPath: string,
  changes: StudioChange[] = [],
): StudioCompanionPayload {
  return {
    companionPath,
    changes,
    specs: [],
    shipped: [],
    topology: null,
    worksets: [],
    linkedRepositories: [],
    ticketFormat: "none",
    worksetProblems: [],
    warnings: [],
  };
}
