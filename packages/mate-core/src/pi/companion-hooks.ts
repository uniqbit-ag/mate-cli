import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import {
  buildArtifactError,
  isPathInside,
  physicalRoot,
  shouldBlockArtifactWrite,
  type CompanionContext,
} from "../opencode/companion-policy";
import { refuseForkedCompanionWrite } from "../opencode/companion-hooks";
import { resolveArtifactTarget } from "../runtime/artifact-refusal";
import { checkCommitAttribution } from "../runtime/commit-attribution-guard";
import { checkSecretAccess, type SecretToolCall } from "../runtime/secret-guard";

const text = (value: unknown): string => (typeof value === "string" ? value : "");

/** `HOME` first, as node's `os.homedir()` reads it on every call in pi. */
function homeFolder(): string {
  return process.env.HOME || os.homedir();
}

/**
 * The shell checks read POSIX syntax. PowerShell runs on Windows, where `\\` separates
 * path parts (a POSIX reader takes it as an escape, so `.\\.env` would read as `..env`)
 * and backtick-n and backtick-r are newlines. Rewriting both keeps the checks on the
 * file and the trailer the command really names. Best effort: other escapes
 * (`[char]10`), variables and aliases resolved at run time stay invisible.
 */
function fromPowerShell(command: string): string {
  return command.replaceAll("\\", "/").replace(/`[nr]/g, "\n");
}

const UNICODE_SPACES = /[\u00A0\u2000-\u200A\u202F\u205F\u3000]/g;

/**
 * The path pi opens for a tool's `path` argument: Unicode spaces become spaces,
 * one leading `@` (pi's file-mention syntax) goes, `~` and `~/` expand to the
 * home folder, and a `file://` URL becomes its path. The guard has to judge the
 * file pi will touch, not the spelling the model chose.
 */
function normalizeToolPath(input: string): string {
  let normalized = input.replace(UNICODE_SPACES, " ");
  if (normalized.startsWith("@")) normalized = normalized.slice(1);
  if (normalized === "~") return homeFolder();
  if (normalized.startsWith("~/")) return path.join(homeFolder(), normalized.slice(2));
  if (normalized.startsWith("file://")) {
    try {
      return fileURLToPath(normalized);
    } catch {
      return normalized;
    }
  }
  return normalized;
}

/** pi's built-in tool inputs in the shape the shared secret guard reads. */
function secretToolCall(
  tool: string,
  args: Record<string, unknown>,
  target: (value: unknown) => string,
): SecretToolCall | null {
  switch (tool) {
    case "read":
      return { kind: "read", paths: [target(args.path)] };
    case "write":
      return { kind: "write", writes: [{ path: target(args.path), content: text(args.content) }] };
    case "edit": {
      const edits = Array.isArray(args.edits) ? (args.edits as Record<string, unknown>[]) : [];
      const calls = edits.length > 0 ? edits : [{}];
      // Each write carries the whole call's result, so the policy-file check sees every edit.
      const result = {
        kind: "replace" as const,
        edits: calls.map((edit) => ({
          oldText: text(edit.oldText),
          newText: text(edit.newText),
          all: false,
        })),
      };
      return {
        kind: "write",
        writes: calls.map((edit) => ({
          path: target(args.path),
          content: text(edit.newText),
          result,
        })),
      };
    }
    case "bash":
      return { kind: "shell", command: text(args.command) };
    case "powershell":
      return { kind: "shell", command: fromPowerShell(text(args.command)) };
    case "grep":
      return { kind: "search", paths: [target(args.path)], globs: [text(args.glob)] };
    default:
      return null;
  }
}

/**
 * The refusal for a pi tool call, or `null` to let it run. Same checks, in the
 * same order, as OpenCode's middleware (secrets, commit attribution, artifact
 * writes, forked companion); relative paths resolve against pi's working
 * directory. Tools without a mapping are not checked.
 */
export async function guardPiToolCall(
  context: CompanionContext,
  toolName: string,
  input: unknown,
  options: { cwd: string; env?: Record<string, string | undefined> },
): Promise<string | null> {
  const args = (input ?? {}) as Record<string, unknown>;
  const target = (value: unknown) =>
    text(value) ? resolveArtifactTarget(normalizeToolPath(text(value)), options.cwd) : "";

  try {
    const secretCall = context.companionPath ? secretToolCall(toolName, args, target) : null;
    if (secretCall) {
      // The target is resolved through links, so the companion is compared in the same form.
      const companionRoot = physicalRoot(context.companionPath);
      const refusal = await checkSecretAccess(secretCall, {
        companionPath: context.companionPath,
        isCompanionPath: (filePath) => isPathInside(companionRoot, filePath),
      });
      if (refusal) return refusal;
    }
    if (toolName === "bash" || toolName === "powershell") {
      const command =
        toolName === "powershell" ? fromPowerShell(text(args.command)) : text(args.command);
      const refusal = checkCommitAttribution(command);
      if (refusal) return refusal;
    }
    if (toolName === "write" || toolName === "edit") {
      const filePath = target(args.path);
      if (context.repositoryPath && filePath && shouldBlockArtifactWrite(context, filePath)) {
        return buildArtifactError(context, filePath);
      }
      await refuseForkedCompanionWrite(context, filePath, options.env);
    }
    return null;
  } catch (error) {
    return error instanceof Error ? error.message : String(error);
  }
}
