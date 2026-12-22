import path from "node:path";

export function startFailure(detail: string): string {
  return `mate could not start: ${detail}; run \`mate doctor\``;
}

export function failedStatusText(companionPath: string | undefined): string {
  return companionPath
    ? `mate: ${path.basename(companionPath)} · off (could not start)`
    : "mate: off (could not start)";
}
