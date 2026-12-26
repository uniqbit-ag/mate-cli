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
    allowedAgents: [],
    topology: null,
    worksets: [],
    linkedRepositories: [],
    ticketFormat: "none",
    worksetProblems: [],
    warnings: [],
  };
}
