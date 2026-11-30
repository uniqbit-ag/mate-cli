import type { activateMatePi } from "../src/pi/extension-core";
import type { SessionContextResult } from "../src/runtime/session-context";
import type { ExtensionAPI } from "../src/pi/pi-api";

/**
 * Thin entry: node builtins only at top level, so a broken install can still
 * be told apart from a missing one. mate-core loads lazily, and any failure
 * there blocks pi's tools instead of leaving a companion session unguarded.
 */
const LOADED = Symbol.for("mate.pi-extension.loaded");

interface Core {
  activateMatePi: typeof activateMatePi;
}

export interface MatePiExtensionOptions {
  loadCore?: () => Promise<Core>;
  env?: Record<string, string | undefined>;
  cwd?: string;
  argv?: readonly string[];
  querySessionContext?: (dir: string) => Promise<SessionContextResult>;
}

function failClosed(pi: ExtensionAPI, error: unknown): void {
  const detail = error instanceof Error ? error.message : String(error);
  const reason = `mate could not start: ${detail}; run \`mate doctor\``;
  let shown = false;
  pi.on("session_start", (_event, ctx) => {
    if (shown) return;
    shown = true;
    ctx.ui.notify(reason, "error");
  });
  pi.on("tool_call", () => ({ block: true, reason }));
}

export function createMatePiExtension(
  options: MatePiExtensionOptions = {},
): (pi: ExtensionAPI) => Promise<void> {
  return async (pi) => {
    const globals = globalThis as Record<symbol, unknown>;
    /** `mate pi` passes `-e` and a wrapped repository's shim loads it too. */
    if (globals[LOADED]) return;
    globals[LOADED] = true;
    /**
     * pi runs every extension again for a new, resumed, forked or reloaded
     * session, after telling the old runtime it is shutting down; only the
     * duplicate load of one pass is dropped.
     */
    pi.on("session_shutdown", () => {
      delete globals[LOADED];
    });

    try {
      const core = await (options.loadCore ?? (() => import("../src/pi/extension-core")))();
      await core.activateMatePi(pi, {
        env: options.env ?? process.env,
        cwd: options.cwd ?? process.cwd(),
        argv: options.argv ?? process.argv,
        querySessionContext: options.querySessionContext,
      });
    } catch (error) {
      failClosed(pi, error);
    }
  };
}

export default createMatePiExtension();
