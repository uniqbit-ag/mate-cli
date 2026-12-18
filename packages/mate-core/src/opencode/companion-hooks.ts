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

const repairedCompanions = new Set<string>();

function launchForbidsGitRepair(env: Record<string, string | undefined>): boolean {
  return (
    hasLaunchEnvironment(env) &&
    (env[MATE_ENV.repositoryPath] !== undefined || env[MATE_ENV.gitAutoMode] !== "1")
  );
}

export async function repairCompanionGitOnce(
  context: CompanionContext,
  env: Record<string, string | undefined> = process.env,
  directory?: string,
): Promise<string[]> {
  if (!context.companionPath || launchForbidsGitRepair(env)) return [];
  if (directory && repositoryWrappedForOpenCode(directory)) return [];
  if (repairedCompanions.has(context.companionPath)) return [];
  repairedCompanions.add(context.companionPath);

  return unattendedSyncStalenessLines(
    await syncCompanionUnattended(context.companionPath, { lock: "try" }),
    "opencode",
  );
}

export function resetCompanionGitRepairGuard(): void {
  repairedCompanions.clear();
}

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
 * order.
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
