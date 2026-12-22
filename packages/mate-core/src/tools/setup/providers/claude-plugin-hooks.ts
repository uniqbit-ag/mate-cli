import fs from "node:fs";
import path from "node:path";

import { getClaudePluginRoot } from "../../../lib/package-paths";
import { PROJECTED_FLAG } from "../../../runtime/projected-flag";
import { runtimeClaudePluginRoot } from "../../../runtime/runtime-directory";
import { hookGroupKey, type ClaudeHookGroup } from "./claude-format";

const GUARD_HOOK_SHIM = "validate-artifact-path.mjs";
const RTK_WORKTREE_GIT_HOOK_SHIM = "rtk-worktree-git.mjs";
const GUIDANCE_HOOK_SHIM = "session-guidance.mjs";
const BANNER_HOOK_SHIM = "session-banner.mjs";
const PREPARE_HOOK_SHIM = "session-prepare.mjs";
const INSTRUCTIONS_HOOK_SHIM = "companion-instructions.mjs";
const SESSION_END_HOOK_SHIM = "session-end.mjs";
const ATTENTION_HOOK_SHIM = "session-attention.mjs";
const TURN_HOOK_SHIM = "workflow-turn.mjs";
const TURN_HOOK_EVENTS = ["UserPromptSubmit", "PostToolUse", "Stop"] as const;
const PLUGIN_ROOT_TOKEN = "${CLAUDE_PLUGIN_ROOT}";

interface PluginHookWiring {
  hooks?: Record<string, ClaudeHookGroup[]>;
}

function readPluginHookWiring(pluginRoot: string): PluginHookWiring {
  try {
    const parsed = JSON.parse(
      fs.readFileSync(path.join(pluginRoot, "hooks", "hooks.json"), "utf8"),
    ) as unknown;
    if (parsed && typeof parsed === "object") return parsed as PluginHookWiring;
  } catch {}
  return {};
}

function mapCommands(
  group: ClaudeHookGroup,
  rewrite: (command: string) => string,
): ClaudeHookGroup {
  return {
    ...group,
    hooks: (group.hooks ?? []).map((hook) => ({
      ...hook,
      ...(hook.command ? { command: rewrite(hook.command) } : {}),
    })),
  };
}

function resolveCommands(group: ClaudeHookGroup, pluginRoot: string): ClaudeHookGroup {
  return mapCommands(group, (command) => command.split(PLUGIN_ROOT_TOKEN).join(pluginRoot));
}

function runsShim(group: ClaudeHookGroup, shim: string): boolean {
  return (group.hooks ?? []).some((hook) => (hook.command ?? "").includes(shim));
}

function groupsFor(event: string, shim: string, commandRoot: string): ClaudeHookGroup[] {
  return (readPluginHookWiring(getClaudePluginRoot()).hooks?.[event] ?? []).flatMap((group) =>
    runsShim(group, shim) ? [resolveCommands(group, commandRoot)] : [],
  );
}

/**
 * The guard's `PreToolUse` groups with `${CLAUDE_PLUGIN_ROOT}` resolved against
 * the runtime link, so the command works with no launch environment.
 */
export function mateGuardHookGroups(
  commandRoot: string = runtimeClaudePluginRoot(),
): ClaudeHookGroup[] {
  return groupsFor("PreToolUse", GUARD_HOOK_SHIM, commandRoot);
}

/** The RTK git deny `PreToolUse` group, resolved the same way. */
export function mateRtkWorktreeGitHookGroups(
  commandRoot: string = runtimeClaudePluginRoot(),
): ClaudeHookGroup[] {
  return groupsFor("PreToolUse", RTK_WORKTREE_GIT_HOOK_SHIM, commandRoot);
}

/** The guidance hook's `SessionStart` groups, resolved the same way. */
export function mateGuidanceHookGroups(
  commandRoot: string = runtimeClaudePluginRoot(),
): ClaudeHookGroup[] {
  return groupsFor("SessionStart", GUIDANCE_HOOK_SHIM, commandRoot);
}

/** The banner's `SessionStart` group, resolved the same way and carrying `PROJECTED_FLAG`. */
export function mateBannerHookGroups(
  commandRoot: string = runtimeClaudePluginRoot(),
): ClaudeHookGroup[] {
  return withProjectedFlag(groupsFor("SessionStart", BANNER_HOOK_SHIM, commandRoot));
}

function withProjectedFlag(groups: ClaudeHookGroup[]): ClaudeHookGroup[] {
  return groups.map((group) => mapCommands(group, (command) => `${command} ${PROJECTED_FLAG}`));
}

/** The `SubagentStart` instruction group, resolved the same way and carrying `PROJECTED_FLAG`. */
export function mateInstructionHookGroups(
  commandRoot: string = runtimeClaudePluginRoot(),
): ClaudeHookGroup[] {
  return withProjectedFlag(groupsFor("SubagentStart", INSTRUCTIONS_HOOK_SHIM, commandRoot));
}

/**
 * The session-prepare `SessionStart` group, resolved the same way and carrying `PROJECTED_FLAG`.
 * Its `timeout` sits above the shim's own bound, so Claude Code never kills a prepare the shim
 * has not given up on.
 */
export function mateSessionPrepareHookGroups(
  commandRoot: string = runtimeClaudePluginRoot(),
): ClaudeHookGroup[] {
  return withProjectedFlag(groupsFor("SessionStart", PREPARE_HOOK_SHIM, commandRoot));
}

/** The session registry's `SessionEnd` group, resolved the same way and carrying `PROJECTED_FLAG`. */
export function mateSessionEndHookGroups(
  commandRoot: string = runtimeClaudePluginRoot(),
): ClaudeHookGroup[] {
  return withProjectedFlag(groupsFor("SessionEnd", SESSION_END_HOOK_SHIM, commandRoot));
}

export function mateAttentionHookGroups(
  commandRoot: string = runtimeClaudePluginRoot(),
): ClaudeHookGroup[] {
  return withProjectedFlag(groupsFor("Notification", ATTENTION_HOOK_SHIM, commandRoot));
}

/** The turn hook's groups by event, resolved the same way and carrying `PROJECTED_FLAG`. */
export function mateTurnHookGroups(
  commandRoot: string = runtimeClaudePluginRoot(),
): Record<string, ClaudeHookGroup[]> {
  return Object.fromEntries(
    TURN_HOOK_EVENTS.map((event) => [
      event,
      withProjectedFlag(groupsFor(event, TURN_HOOK_SHIM, commandRoot)),
    ]),
  );
}

function mateOwnHookGroups(commandRoot: string): ClaudeHookGroup[] {
  return [
    ...Object.values(mateTurnHookGroups(commandRoot)).flat(),
    ...mateGuardHookGroups(commandRoot),
    ...mateRtkWorktreeGitHookGroups(commandRoot),
    ...mateGuidanceHookGroups(commandRoot),
    ...mateBannerHookGroups(commandRoot),
    ...mateSessionPrepareHookGroups(commandRoot),
    ...mateInstructionHookGroups(commandRoot),
    ...mateSessionEndHookGroups(commandRoot),
    ...mateAttentionHookGroups(commandRoot),
  ];
}

const ownGroupKeys = new Map<string, ReadonlySet<string>>();

function mateOwnHookGroupKeys(runtimeRoot: string, installRoot: string): ReadonlySet<string> {
  const memoKey = `${runtimeRoot}\0${installRoot}`;
  let keys = ownGroupKeys.get(memoKey);
  if (!keys) {
    keys = new Set(
      [...mateOwnHookGroups(runtimeRoot), ...mateOwnHookGroups(installRoot)].map(hookGroupKey),
    );
    ownGroupKeys.set(memoKey, keys);
  }
  return keys;
}

/**
 * Whether a hook group is one the working target placed. Both the runtime-link
 * form and the install-path form an older release wrote are recognized.
 */
export function isMateOwnedHookGroup(group: ClaudeHookGroup): boolean {
  return mateOwnHookGroupKeys(runtimeClaudePluginRoot(), getClaudePluginRoot()).has(
    hookGroupKey(group),
  );
}

/** Whether a hook group runs Mate's session-prepare shim, in any release's form. */
export function isMateSessionPrepareHookGroup(group: ClaudeHookGroup): boolean {
  return runsShim(group, PREPARE_HOOK_SHIM);
}
