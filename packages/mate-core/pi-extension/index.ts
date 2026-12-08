import path from "node:path";

import type { activateMatePi } from "../src/pi/extension-core";
import type { SessionContextResult } from "../src/runtime/session-context";
import type { ExtensionAPI } from "../src/pi/pi-api";

/**
 * Thin entry: node builtins only at top level, so a broken install can still
 * be told apart from a missing one. mate-core loads lazily, and any failure
 * there blocks pi's tools instead of leaving a companion session unguarded.
 */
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
  // Same text as the core's failed runtime; the core is not loaded on this path.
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

/** True for the first load in a session; a later load sees the claim and backs off. */
function claimSession(pi: ExtensionAPI, state: () => MateState): boolean {
  const events = pi.events as Partial<ExtensionAPI["events"]> | undefined;
  if (typeof events?.emit !== "function" || typeof events.on !== "function") return true;
  const claim = { taken: false };
  events.emit(CLAIM_CHANNEL, claim);
  if (claim.taken) return false;
  events.on(CLAIM_CHANNEL, (later) => {
    (later as typeof claim).taken = true;
  });
  // Lets another extension ask whether Mate is loaded, without touching the claim:
  // a listener on the claim channel would make Mate itself back off.
  events.on(STATUS_CHANNEL, (probe) => {
    (probe as { mate?: MateState }).mate = state();
  });
  return true;
}

export function createMatePiExtension(
  options: MatePiExtensionOptions = {},
): (pi: ExtensionAPI) => Promise<void> {
  return async (pi) => {
    // "on" until activation fails; a probe before activation finishes cannot know better.
    let state: MateState = "on";
    /**
     * `mate pi` passes `-e` and a wrapped repository's shim loads it too, in one
     * session. Those loads share pi's per-session event bus, so the first one claims
     * the session there. A sub-agent session that loads this extension has a bus of
     * its own, so it is claimed separately. pi drops a session's subscriptions when
     * it replaces or reloads the runtime, so a new pass starts unclaimed. Without
     * a bus there is nothing to dedupe on, so the session activates; a claim that
     * throws lands in failClosed, never in an unguarded session.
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
