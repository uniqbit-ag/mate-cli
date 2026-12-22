import { renderedDocument } from "./runtime-document-manifest";

export function undeclaredDestinationDoesNotCompile(): void {
  // @ts-expect-error -- `.claude/settings.json` is not a declared runtime document
  renderedDocument(".claude/settings.json", []);
}
