import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

import {
  agentShellVariables,
  sessionIdVariables,
} from "../packages/mate-core/src/runtime/agent-runtimes";

export const TEST_HOME_ENV = "MATE_TEST_HOME";
export const REAL_HOME_ENV = "MATE_TEST_REAL_HOME";

/**
 * Prepares `home` and returns the environment a test run starts with. Package and toolchain
 * caches keep pointing at the real ones under `realHome`.
 */
export function isolatedTestEnv(
  base: NodeJS.ProcessEnv,
  home: string,
  realHome: string,
  options: { containers?: boolean } = {},
): NodeJS.ProcessEnv {
  const noUpdateAvailable = "lastChecked: 2099-01-01T00:00:00.000Z\nlatestVersion: null\n";
  fs.mkdirSync(path.join(home, ".mate"), { recursive: true });
  for (const file of ["update-state-uniqbit-mate.yaml", "update-state-uniqbit-mate-canary.yaml"]) {
    fs.writeFileSync(path.join(home, ".mate", file), noUpdateAvailable);
  }
  // Git for Windows turns `core.autocrlf` on in its system configuration.
  // No auto-maintenance: its detached process can recreate `.git` after a test deletes the clone.
  fs.writeFileSync(
    path.join(home, ".gitconfig"),
    "[user]\n\tname = Mate Tests\n\temail = tests@example.invalid\n[init]\n\tdefaultBranch = main\n" +
      "[maintenance]\n\tauto = false\n[gc]\n\tauto = 0\n[core]\n\tautocrlf = false\n",
  );

  const env: NodeJS.ProcessEnv = {
    ...base,
    HOME: home,
    USERPROFILE: home,
    [TEST_HOME_ENV]: home,
  };
  const testControls = new Set([
    "MATE_RUN_REAL_AGENT_TESTS",
    "MATE_CONTAINER_RUNTIME",
    "MATE_DISABLE_OPENCODE_PLUGIN_PREFETCH",
  ]);
  for (const name of Object.keys(env)) {
    if (name.startsWith("MATE_") && !name.startsWith("MATE_TEST_") && !testControls.has(name)) {
      delete env[name];
    }
  }
  for (const name of [
    "OPENCODE_CONFIG_DIR",
    "OPENCODE_CONFIG_CONTENT",
    "CLAUDE_CONFIG_DIR",
    "PI_CODING_AGENT_DIR",
    "PI_SESSION_FILE",
  ]) {
    delete env[name];
  }
  for (const name of agentShellVariables()) delete env[name];
  for (const [name] of sessionIdVariables()) delete env[name];
  for (const name of ["XDG_CONFIG_HOME", "XDG_DATA_HOME", "XDG_STATE_HOME", "XDG_CACHE_HOME"]) {
    delete env[name];
  }
  env.GIT_CONFIG_NOSYSTEM = "1";
  env.LEFTHOOK = "0";
  for (const name of [
    "GIT_CONFIG_GLOBAL",
    "GIT_CONFIG_SYSTEM",
    "GIT_SSH_COMMAND",
    "GIT_EDITOR",
    "GIT_TERMINAL_PROMPT",
    "GIT_ASKPASS",
  ]) {
    delete env[name];
  }
  const caches: Array<[string, string]> = [
    ["BUN_INSTALL_CACHE_DIR", path.join(realHome, ".bun", "install", "cache")],
    ["npm_config_cache", path.join(realHome, ".npm")],
    ["CARGO_HOME", path.join(realHome, ".cargo")],
    ["RUSTUP_HOME", path.join(realHome, ".rustup")],
    ["UV_CACHE_DIR", path.join(realHome, ".cache", "uv")],
  ];
  for (const [name, dir] of caches) {
    if (env[name] === undefined && fs.existsSync(dir)) env[name] = dir;
  }
  if (options.containers !== false) Object.assign(env, containerRuntimeEnv(base, realHome));
  return env;
}

/**
 * The container runtime finds its daemon through files under HOME: Podman's
 * machine connection on macOS, Docker's context. Resolved here, while HOME is
 * still the real one, and handed on through each runtime's own variables.
 */
function containerRuntimeEnv(base: NodeJS.ProcessEnv, realHome: string): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  const dockerConfig = path.join(realHome, ".docker");
  if (base.DOCKER_CONFIG === undefined && fs.existsSync(dockerConfig)) {
    env.DOCKER_CONFIG = dockerConfig;
  }
  if (base.CONTAINER_HOST === undefined) {
    const connection = defaultPodmanConnection(base);
    if (connection?.URI) {
      env.CONTAINER_HOST = connection.URI;
      if (connection.Identity) env.CONTAINER_SSHKEY = connection.Identity;
    }
  }
  return env;
}

type PodmanConnection = { Default?: boolean; URI?: string; Identity?: string };

function defaultPodmanConnection(base: NodeJS.ProcessEnv): PodmanConnection | undefined {
  const listed = spawnSync("podman", ["system", "connection", "list", "--format", "json"], {
    encoding: "utf8",
    env: base,
  });
  if (listed.status !== 0) return undefined;
  try {
    const connections = JSON.parse(listed.stdout) as PodmanConnection[];
    return connections.find((connection) => connection.Default);
  } catch {
    return undefined;
  }
}
