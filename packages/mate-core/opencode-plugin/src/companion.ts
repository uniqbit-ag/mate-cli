import fs from "node:fs";

import type { Context } from "@opencode/plugin/promise/plugin";
import {
  applyCompanionShellEnv,
  buildSystemPrompt,
  missingRuntimeDirectoryMessage,
  resolveWrapperBinPath,
} from "../../src/runtime/companion-session";
import { COMPANION_POLICY_MARKER, type MateGuidanceFile } from "../../src/runtime/guidance";

import type { CompanionContext } from "../../src/opencode/companion-policy";
import type { LaunchEnvironment } from "./launch-environment";
import { resolveOpenCodeGuidance } from "../../src/opencode/projected-guidance";
import { runtimeMateBin } from "../../src/runtime/runtime-directory";

export { missingRuntimeDirectoryMessage };

/** The runtime-directory launcher for the Mate CLI; `null` until a `mate` run wrote it. */
export function resolveMateBin(): string | null {
  const launcher = runtimeMateBin();
  return fs.existsSync(launcher) ? launcher : null;
}

function buildStartupError(details: string[]): Error {
  return new Error(
    [
      "Mate OpenCode companion plugin is incomplete and cannot start.",
      ...details.map((detail) => `- ${detail}`),
      "Launch through `mate opencode`, or run `mate wrap` so the guidance resolves from the Projection Root.",
    ].join("\n"),
  );
}

/**
 * Env first, projection second. A session Mate launched carries the payload;
 * an Unmanaged Session in a wrapped repository builds the same payload from the
 * companion the projection names, with the Capability names read live.
 */
function loadGuidance(env: LaunchEnvironment, directory: string): MateGuidanceFile | null {
  const { guidance, errors } = resolveOpenCodeGuidance(env, directory);
  if (errors.length > 0) throw buildStartupError(errors);
  return guidance;
}

function readSystemText(part: unknown): string {
  if (typeof part === "string") return part;
  if (typeof part !== "object" || part === null || !("text" in part)) return "";
  return typeof part.text === "string" ? part.text : "";
}

function companionPathsResult(context: CompanionContext, wrapperBinPath: string) {
  return {
    content: JSON.stringify(
      {
        companionFrameworkPath: context.companionPath,
        wrapperBinPath,
        ...(context.repositoryPath
          ? { repositoryPath: context.repositoryPath, repositoryId: context.repositoryId }
          : {}),
        policy: JSON.parse(context.policyJson || "{}"),
      },
      null,
      2,
    ),
    metadata: {
      companionPath: context.companionPath,
      wrapperBinPath,
      ...(context.repositoryPath ? { repositoryPath: context.repositoryPath } : {}),
    },
  };
}

/**
 * A wrapped repository lists this plugin in its own project config, so a
 * managed launch may load it twice; the marker keeps the second load inert.
 */
function hasCompanionPolicy(system: unknown[]): boolean {
  return system.map(readSystemText).join("\n").includes(COMPANION_POLICY_MARKER);
}

/**
 * Collapses the whole system prompt into a single entry. OpenCode sends each
 * `system[]` element as its own system message, and some self-hosted chat
 * templates (e.g. Qwen served via vLLM) reject any system message that is not
 * the very first one.
 */
function mergeCompanionSystem(system: unknown[], companion: string): string[] {
  if (hasCompanionPolicy(system)) return system.map(readSystemText);
  const parts: string[] = [];
  for (const text of [...system.map(readSystemText), companion]) {
    const trimmed = text.trim();
    if (trimmed.length > 0) parts.push(trimmed);
  }
  return parts.length > 0 ? [parts.join("\n\n")] : [];
}

/**
 * Registers guidance, compaction context, shell env, and `companion_paths`.
 * `env` is the launch environment the caller decided to trust; `{}` resolves
 * everything from the Projection Root.
 */
export async function registerCompanion(
  api: Context,
  context: CompanionContext,
  env: LaunchEnvironment = process.env,
): Promise<void> {
  const guidance = loadGuidance(env, api.location.directory);
  if (!guidance) return;
  /** Reported, not thrown: the guardrails registered before this must stay live. */
  const wrapperBinPath = resolveWrapperBinPath(env);
  if (!wrapperBinPath) {
    console.error(`mate: ${missingRuntimeDirectoryMessage()}`);
    return;
  }

  const companion = buildSystemPrompt(context, guidance, wrapperBinPath).join("\n");

  await api.session.hook("context", (event) => {
    const merged = mergeCompanionSystem(event.system, companion);
    event.system.splice(
      0,
      event.system.length,
      ...merged.map((text) => ({ type: "text" as const, text }) as never),
    );
  });

  await api.session.hook("compaction", (event) => {
    if (hasCompanionPolicy(event.system)) return;
    event.system.push({ type: "text", text: companion } as never);
  });

  await api.shell.hook("create.before", (event) => {
    applyCompanionShellEnv(context, event.env, wrapperBinPath, env, "opencode");
  });

  await api.tool.transform((editor) => {
    editor.add({
      name: "companion_paths",
      description: `Return active ${context.frameworkName} companion framework and working repository paths.`,
      input: { type: "object", properties: {}, additionalProperties: false },
      async execute() {
        return companionPathsResult(context, wrapperBinPath);
      },
    });
  });
}
