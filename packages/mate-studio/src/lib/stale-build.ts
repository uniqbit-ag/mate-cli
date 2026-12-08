// Engines word a failed dynamic import differently; Vite adds its own for a missing stylesheet.
const FAILED_CODE_LOAD = [
  "Failed to fetch dynamically imported module",
  "error loading dynamically imported module",
  "Importing a module script failed",
  "Unable to preload CSS",
];

/** Whether the browser could not load a view's code, as after the build on disk changed. */
export function isFailedCodeLoad(error: unknown): boolean {
  const message = error instanceof Error ? error.message : "";
  return FAILED_CODE_LOAD.some((known) => message.includes(known));
}
