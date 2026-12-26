import type { FinisherFactory } from "./finisher";
import { openspecFinisher } from "./openspec";

const FINISHERS: Record<string, FinisherFactory> = {
  openspec: openspecFinisher,
};

export const DEFAULT_FINISHER_TYPE = "openspec";

export function selectFinisher(type: string): FinisherFactory | undefined {
  return FINISHERS[type];
}

export function knownFinisherTypes(): string[] {
  return Object.keys(FINISHERS);
}
