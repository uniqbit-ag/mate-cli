import type { DynamicToolUIPart, ToolUIPart } from "ai";

export type ToolPart = ToolUIPart | DynamicToolUIPart;

export function stepFailed(state: ToolPart["state"]): boolean {
  return state === "output-error" || state === "output-denied";
}

export function stepUnfinished(state: ToolPart["state"]): boolean {
  return state === "input-streaming" || state === "input-available";
}
