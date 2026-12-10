import type { Context } from "@opencode/plugin/promise/plugin";

import { resolveArtifactTarget, spellingsBelowRoot } from "../runtime/artifact-refusal";
import { checkCommitAttribution } from "../runtime/commit-attribution-guard";
import {
  companionForkRefusal,
  syncCompanionUnattended,
  unattendedSyncStalenessLines,
} from "../runtime/companion-sync";
import { hasLaunchEnvironment } from "../runtime/env";
import { MATE_ENV } from "../runtime/env-names";
import { recordRefusal } from "../runtime/friction-recorder";
import type { FrictionCheck } from "../runtime/friction-fingerprint";
import { resolveProjection } from "../runtime/projection";
import { secretRefusal, type SecretToolCall } from "../runtime/secret-guard";
import type { SecretRefusalCause } from "../runtime/secret-refusal-cause";
import { isSecretPolicyFile } from "../runtime/secret-policy-weakening";
import { routeTokensaveInput } from "../runtime/tokensave-route";
import { readWrapStateSync } from "../runtime/wrap-state";
import {
  buildArtifactError,
  expandHome,
  extractPatchAdditions,
  extractPatchPaths,
  isArtifactPath,
  isCompanionTarget,
  isPathInside,
  physicalRoot,
  shouldBlockArtifactWrite,
  type CompanionContext,
} from "./companion-policy";

/** The Working Repository above `directory`, when it is wrapped for OpenCode. */
export function repositoryWrappedForOpenCode(directory: string): string | undefined {
  const projection = resolveProjection(directory);
  if (!projection || !readWrapStateSync(projection.repoRoot).runtimes.has("opencode")) {
    return undefined;
  }
  return projection.repoRoot;
}

/**
 * Keyed by companion so a double-loaded plugin repairs at most once per
 * session, which is the guarantee the spec asks for.
 */
const repairedCompanions = new Set<string>();

/**
 * A fetch at session start, for a location Session Prepare does not serve.
 * In a repository wrapped for OpenCode the plugin's background sync performs
 * the same unattended operation, so this one steps aside. Elsewhere it only
 * tries the companion lock: a held lock means another sync is already on it.
 * The launch-environment gate comes first so a Managed Session does no Git
 * work at all; the consent gate is the operation's own.
 */
export async function repairCompanionGitOnce(
  context: CompanionContext,
  env: Record<string, string | undefined> = process.env,
  directory?: string,
): Promise<string[]> {
  if (
    !context.companionPath ||
    (hasLaunchEnvironment(env) &&
      (env[MATE_ENV.repositoryPath] !== undefined || env[MATE_ENV.gitAutoMode] !== "1"))
  )
    return [];
  if (directory && repositoryWrappedForOpenCode(directory)) return [];
  if (repairedCompanions.has(context.companionPath)) return [];
  repairedCompanions.add(context.companionPath);

  /**
   * Operator-facing only: a model told to run the command would run it
   * unattended. The V2 server API has no toast; the notes reach the operator
   * through the persisted record and the TUI's staleness lines.
   */
  return unattendedSyncStalenessLines(
    await syncCompanionUnattended(context.companionPath, { lock: "try" }),
    "opencode",
  );
}

/** Test seam: the once-per-session guard is process-wide by design. */
export function resetCompanionGitRepairGuard(): void {
  repairedCompanions.clear();
}

/**
 * Writing artifacts on top of a forked companion is the state in which the
 * eventual reconciliation destroys work. The verdict comes from `runtime/`, so
 * the Claude hook and this middleware refuse the same writes for the same
 * reason — including the launch-environment gate that keeps a Managed
 * Launch's Git decision authoritative for the session it started.
 */
export async function refuseForkedCompanionWrite(
  context: CompanionContext,
  filePath: string,
  env: Record<string, string | undefined> = process.env,
): Promise<void> {
  if (!filePath || !isCompanionTarget(context, filePath)) return;
  // A case-insensitive filesystem may spell the folder otherwise on disk than as typed.
  const companionRoot = physicalRoot(context.companionPath);
  if (!spellingsBelowRoot(filePath, context.repositoryPath, companionRoot).some(isArtifactPath)) {
    return;
  }
  const refusal = await companionForkRefusal(env, context.companionPath, {
    target: resolveArtifactTarget(filePath, context.repositoryPath),
  });
  if (refusal) throw new GuardRefusal("fork", refusal);
}

/** A guard refusal; its message is what the agent sees, `check` names the check that refused. */
export class GuardRefusal extends Error {
  readonly check: FrictionCheck;
  readonly secretCause?: SecretRefusalCause;

  constructor(check: FrictionCheck, message: string, secretCause?: SecretRefusalCause) {
    super(message);
    this.check = check;
    this.secretCause = secretCause;
  }
}

const textOf = (value: unknown) => (typeof value === "string" ? value : "");

/** OpenCode tool inputs in the shape the shared secret guard reads. */
function secretToolCall(
  context: CompanionContext,
  tool: string,
  args: Record<string, unknown>,
): SecretToolCall | null {
  const target = (value: unknown) =>
    textOf(value) ? resolveArtifactTarget(textOf(value), context.repositoryPath) : "";
  switch (tool) {
    case "read":
      return { kind: "read", paths: [target(args.filePath)] };
    case "write":
      return {
        kind: "write",
        writes: [{ path: target(args.filePath), content: textOf(args.content) }],
      };
    case "edit":
      return {
        kind: "write",
        writes: [
          {
            path: target(args.filePath),
            content: textOf(args.newString),
            result: {
              kind: "replace",
              edits: [
                {
                  oldText: textOf(args.oldString),
                  newText: textOf(args.newString),
                  all: args.replaceAll === true,
                },
              ],
            },
          },
        ],
      };
    case "apply_patch": {
      const patchText = textOf(args.patchText);
      return {
        kind: "write",
        writes: [
          ...extractPatchAdditions(patchText).map((addition) => ({
            path: target(addition.path),
            content: addition.content,
          })),
          // A patch's result is not replayed, so a patch touching the policy file is judged unknown.
          ...extractPatchPaths(patchText)
            .map(target)
            .filter((filePath) => isSecretPolicyFile(filePath, context.companionPath))
            .map((filePath) => ({
              path: filePath,
              content: "",
              result: { kind: "unknown" as const },
            })),
        ],
      };
    }
    case "bash":
      return { kind: "shell", command: textOf(args.command) };
    case "grep":
      return { kind: "search", paths: [target(args.path)], globs: [textOf(args.include)] };
    default:
      return null;
  }
}

/** OpenCode v2 names these tools `patch` and `shell` and their file argument `path`; v1 names are kept. */
const V1_TOOL_NAMES: Record<string, string> = { patch: "apply_patch", shell: "bash" };

/**
 * Rejects when the tool call touches a secret, commits with a model co-author
 * trailer, or would write an artifact outside the companion. Checked in that
 * order, as in the Claude hook.
 */
export async function guardToolInput(
  context: CompanionContext,
  toolName: string,
  input: unknown,
  env: Record<string, string | undefined> = process.env,
): Promise<void> {
  const tool = V1_TOOL_NAMES[toolName] ?? toolName;
  const args = { ...(input as Record<string, unknown> | undefined) };
  if (args.filePath === undefined) args.filePath = args.path;
  for (const key of ["filePath", "path"]) {
    if (typeof args[key] === "string") args[key] = expandHome(args[key]);
  }

  const secretCall = context.companionPath ? secretToolCall(context, tool, args) : null;
  if (secretCall) {
    // The target is resolved through links, so the companion is compared in the same form.
    const companionRoot = physicalRoot(context.companionPath);
    const refusal = await secretRefusal(secretCall, {
      companionPath: context.companionPath,
      isCompanionPath: (filePath) => isPathInside(companionRoot, filePath),
    });
    if (refusal) throw new GuardRefusal("secret", refusal.message, refusal.cause);
  }
  if (tool === "bash") {
    const refusal = checkCommitAttribution(String(args.command ?? ""));
    if (refusal) throw new GuardRefusal("attribution", refusal);
  }
  const filePaths =
    tool === "write" || tool === "edit"
      ? [String(args.filePath ?? "")]
      : tool === "apply_patch"
        ? extractPatchPaths(String(args.patchText ?? ""))
        : [];

  for (const filePath of filePaths) {
    if (context.repositoryPath && filePath && shouldBlockArtifactWrite(context, filePath)) {
      throw new GuardRefusal("artifact", buildArtifactError(context, filePath));
    }
    await refuseForkedCompanionWrite(context, filePath, env);
  }
}

/**
 * Registers the companion guardrails on an OpenCode V2 plugin context.
 * The caller resolves `context` and skips this when no companion resolved;
 * `env` is the launch environment the caller decided to trust.
 */
export async function registerCompanionHooks(
  api: Context,
  context: CompanionContext,
  env: Record<string, string | undefined> = process.env,
): Promise<void> {
  /**
   * Anything escaping the repair would cost the session every guardrail
   * below to save a synchronization that is optional by design.
   */
  await repairCompanionGitOnce(context, env, api.location.directory).catch(() => []);

  await api.tool.hook("execute.before", async (event) => {
    try {
      await guardToolInput(context, event.tool, event.input, env);
    } catch (error) {
      if (error instanceof GuardRefusal) {
        const nudge = recordToolRefusal(error, event, context, env);
        if (nudge) error.message = `${error.message}\n${nudge}`;
      }
      throw error;
    }
  });
}

function recordToolRefusal(
  refusal: GuardRefusal,
  event: { tool: string; sessionID: string; input: unknown },
  context: CompanionContext,
  env: Record<string, string | undefined>,
): string | null {
  const tool = V1_TOOL_NAMES[event.tool] ?? event.tool;
  const args = (event.input && typeof event.input === "object" ? event.input : {}) as Record<
    string,
    unknown
  >;
  const paths =
    tool === "apply_patch"
      ? extractPatchPaths(textOf(args.patchText))
      : [textOf(args.filePath) || textOf(args.path)];
  return recordRefusal({
    check: refusal.check,
    toolKind: secretToolCall(context, tool, args)?.kind ?? "other",
    message: refusal.message,
    paths,
    secretCause: refusal.secretCause,
    companionPath: context.companionPath,
    repositoryPath: context.repositoryPath || null,
    runtime: "opencode",
    sessionId: event.sessionID,
    env,
  });
}

/** Registers tokensave worktree routing on an OpenCode V2 plugin context. */
export async function registerTokensaveRouting(api: Context): Promise<void> {
  await api.tool.hook("execute.before", (event) => routeTokensaveCall(api, event));
}

/** OpenCode names an MCP tool `<server>_<tool>`, also when called from inside `execute`. */
const TOKENSAVE_TOOL = /^tokensave_/;

interface ToolCallEvent {
  tool: string;
  readonly sessionID: string;
  input: unknown;
}

/**
 * Points a tokensave call at the linked worktree the calling session works in.
 * The session's directory is read per call: `mate_enter_worktree` moves a
 * session after the plugin, and `api.location`, were set up. `api.location`
 * is the checkout the MCP server serves, which is never routed.
 */
async function routeTokensaveCall(api: Context, event: ToolCallEvent): Promise<void> {
  if (!TOKENSAVE_TOOL.test(event.tool)) return;
  const routed = routeTokensaveInput(
    event.tool,
    await sessionDirectory(api, event.sessionID),
    event.input,
    { servedDirectory: api.location.directory },
  );
  if (routed) event.input = routed;
}

/**
 * The session's current directory, else the plugin's start directory: routing
 * never blocks a call.
 */
async function sessionDirectory(api: Context, sessionID: string): Promise<string> {
  try {
    const session = await api.session.get({ sessionID: sessionID as never });
    return session.location.directory;
  } catch {
    return api.location.directory;
  }
}
