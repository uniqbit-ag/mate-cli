import { Plugin } from "@opencode/plugin";
import type { Context } from "@opencode/plugin/promise/plugin";
import {
  registerCompanionHooks,
  repositoryWrappedForOpenCode,
} from "../../src/opencode/companion-hooks";
import { registerMateServer, removeServerPasswords } from "../../src/opencode/background-server";
import { readContext } from "../../src/opencode/companion-policy";
import { registerEnterWorktree } from "../../src/opencode/enter-worktree";
import { registerSessionPrepare } from "../../src/opencode/session-prepare";
import { registerOpenCodeSessions } from "../../src/opencode/session-register";
import { registerTurnHook, spawnNextHandoff } from "../../src/opencode/turn-hook";
import { hasLaunchEnvironment } from "../../src/runtime/env";
import { guardLaunchEnvironment } from "../../src/runtime/launch-env-guard";
import { spawnPrepareRunner } from "../../src/runtime/session-prepare-runner";
import { readWrapStateSync } from "../../src/runtime/wrap-state";

import { registerCompanionAccess } from "./add-dir";
import { missingRuntimeDirectoryMessage, registerCompanion, resolveMateBin } from "./companion";
import { pluginLaunchEnvironment, type LaunchEnvironment } from "./launch-environment";

async function registerPrepare(api: Context, companionPath: string, env: LaunchEnvironment) {
  if (hasLaunchEnvironment(env)) return undefined;
  const repoRoot = repositoryWrappedForOpenCode(api.location.directory);
  if (!repoRoot) return undefined;
  const mateBin = resolveMateBin();
  if (!mateBin) {
    console.error(`mate: ${missingRuntimeDirectoryMessage()}`);
    return undefined;
  }
  return registerSessionPrepare(api, {
    directory: api.location.directory,
    repoPath: repoRoot,
    companionPath,
    mateServers: readWrapStateSync(repoRoot).openCodeMcpServers,
    run: spawnPrepareRunner(mateBin, repoRoot),
  });
}

async function registerTurns(api: Context, companionPath: string, env: LaunchEnvironment) {
  const mateBin = resolveMateBin();
  if (!mateBin) return undefined;
  const handoffEnv = {
    ...process.env,
    ...env,
    MATE_ARTIFACT_PATH: companionPath,
    MATE_AGENT_RUNTIME: "opencode",
  };
  return registerTurnHook(api, {
    companionPath,
    nextHandoff: spawnNextHandoff(mateBin, handoffEnv),
    switchEnv: process.env,
  });
}

/**
 * Mate OpenCode server plugin (OpenCode 2.x). Loaded through the package's
 * `./server` export; stays inert when no companion resolves from the launch
 * environment or a Projection Root above the session directory.
 */
export const MateOpenCodePlugin = Plugin.define({
  id: "mate-opencode-plugin",
  async setup(api) {
    await removeServerPasswords(api);
    const server = await registerMateServer(api);
    const env = { ...pluginLaunchEnvironment(process.env, process.argv) };
    guardLaunchEnvironment(env, api.location.directory);
    const context = readContext(env, api.location.directory);
    if (!context.companionPath) return server ? async () => server.dispose() : undefined;

    await registerCompanionAccess(api, context.companionPath);
    await registerCompanionHooks(api, context, env);
    await registerCompanion(api, context, env);
    const worktreeCleanup = await registerEnterWorktree(api, context);
    const sessionsCleanup = await registerOpenCodeSessions(api).catch(() => undefined);
    const turnCleanup = await registerTurns(api, context.companionPath, env).catch(() => undefined);
    if (sessionsCleanup) server?.onStop(() => sessionsCleanup());
    const prepareCleanup = await registerPrepare(api, context.companionPath, env).catch(
      (error: unknown) => {
        worktreeCleanup();
        turnCleanup?.();
        throw error;
      },
    );
    return async () => {
      server?.dispose();
      worktreeCleanup();
      turnCleanup?.();
      await sessionsCleanup?.({ keepSessions: Boolean(server) });
      await prepareCleanup?.();
    };
  },
});

export default MateOpenCodePlugin;
