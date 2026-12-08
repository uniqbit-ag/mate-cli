// Engines word a failed dynamic import differently; Vite adds its own for a missing stylesheet.
const FAILED_CODE_LOAD = [
  "Failed to fetch dynamically imported module",
  "error loading dynamically imported module",
  "Importing a module script failed",
  "Unable to preload CSS",
];

export function isFailedCodeLoad(error: unknown): boolean {
  const message = error instanceof Error ? error.message : "";
  return FAILED_CODE_LOAD.some((known) => message.includes(known));
}

/** Whether a server function got the server's restart answer, which TanStack Start throws as the response. */
export function isRestartAnswer(error: unknown): boolean {
  return error instanceof Response && error.status === 503;
}
