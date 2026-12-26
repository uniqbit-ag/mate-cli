// Node builtins only at top level, so a broken install still loads this entry and fails closed.
import path from "node:path";

import type { activateMatePi } from "../src/pi/extension-core";
import type { SessionContextResult } from "../src/runtime/session-context";
import type { ExtensionAPI } from "../src/pi/pi-api";

const CLAIM_CHANNEL = "mate.pi-extension.claim";
const STATUS_CHANNEL = "mate.pi-extension.status";
const STATUS_KEY = "mate";

type MateState = "on" | "off";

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

function failClosed(pi: ExtensionAPI, error: unknown, companionPath: string | undefined): void {
  const detail = error instanceof Error ? error.message : String(error);
  const reason = `mate could not start: ${detail}; run \`mate doctor\``;
  let shown = false;
  pi.on("session_start", (_event, ctx) => {
    if (shown) return;
    shown = true;
    ctx.ui.notify(reason, "error");
  });
  const status = companionPath
    ? `mate: ${path.basename(companionPath)} · off (could not start)`
    : "mate: off (could not start)";
  pi.on("session_start", (_event, ctx) => {
    if (ctx.mode === "tui") ctx.ui.setStatus(STATUS_KEY, status);
  });
  pi.on("session_shutdown", (_event, ctx) => {
    if (ctx?.mode === "tui") ctx.ui.setStatus(STATUS_KEY, undefined);
  });
  pi.on("tool_call", () => ({ block: true, reason }));
}

function claimSession(pi: ExtensionAPI, state: () => MateState): boolean {
  const events = pi.events as Partial<ExtensionAPI["events"]> | undefined;
  if (typeof events?.emit !== "function" || typeof events.on !== "function") return true;
  const claim = { taken: false };
  events.emit(CLAIM_CHANNEL, claim);
  if (claim.taken) return false;
  events.on(CLAIM_CHANNEL, (later) => {
    (later as typeof claim).taken = true;
  });
  events.on(STATUS_CHANNEL, (probe) => {
    (probe as { mate?: MateState }).mate = state();
  });
  return true;
}

export function createMatePiExtension(
  options: MatePiExtensionOptions = {},
): (pi: ExtensionAPI) => Promise<void> {
  return async (pi) => {
    let state: MateState = "on";
    /**
     * `mate pi` passes `-e` and a wrapped repository's shim loads it too, in one
     * session; those loads share pi's per-session event bus. A sub-agent session
     * has a bus of its own, and pi drops a session's subscriptions when it replaces
     * or reloads the runtime.
     */
    try {
      if (!claimSession(pi, () => state)) return;
      const core = await (options.loadCore ?? (() => import("../src/pi/extension-core")))();
      await core.activateMatePi(pi, {
        env: options.env ?? process.env,
        cwd: options.cwd ?? process.cwd(),
        argv: options.argv ?? process.argv,
        querySessionContext: options.querySessionContext,
        onFailed: () => {
          state = "off";
        },
      });
    } catch (error) {
      state = "off";
      failClosed(pi, error, (options.env ?? process.env).MATE_ARTIFACT_PATH);
    }
  };
}

export default createMatePiExtension();
