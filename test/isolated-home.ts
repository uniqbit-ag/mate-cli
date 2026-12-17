import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

/** Names the temporary HOME a test run was started with; the guard compares it to the live HOME. */
export const TEST_HOME_ENV = "MATE_TEST_HOME";
/** Explicit opt-out for the rare run that must see the developer's real HOME. */
export const REAL_HOME_ENV = "MATE_TEST_REAL_HOME";

/**
 * Prepares `home` and returns the environment a test run starts with.
 *
 * State lives under the temporary HOME: Mate's own files, the update cache and
 * Git's global configuration. Caches keep pointing at the real ones, since they
 * hold nothing a test can corrupt and an empty one turns every install into a
 * full download.
 */
export function isolatedTestEnv(
  base: NodeJS.ProcessEnv,
  home: string,
  realHome: string,
  options: { containers?: boolean } = {},
): NodeJS.ProcessEnv {
  /**
   * Fresh, with nothing newer on either channel: no test reaches the registry
   * merely by entering `main()`, and none is gated on an update it did not seed.
   */
  const updateState = "lastChecked: 2099-01-01T00:00:00.000Z\nlatestVersion: null\n";
  fs.mkdirSync(path.join(home, ".mate"), { recursive: true });
  for (const file of ["update-state-uniqbit-mate.yaml", "update-state-uniqbit-mate-canary.yaml"]) {
    fs.writeFileSync(path.join(home, ".mate", file), updateState);
  }
  // No auto-maintenance: its detached process can recreate `.git` after a test deletes the clone.
  fs.writeFileSync(
    path.join(home, ".gitconfig"),
    "[user]\n\tname = Mate Tests\n\temail = tests@example.invalid\n[init]\n\tdefaultBranch = main\n" +
      "[maintenance]\n\tauto = false\n[gc]\n\tauto = 0\n",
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
  /**
   * `CLAUDE_CONFIG_DIR` too, or Claude's user settings resolve outside the temporary HOME;
   * `PI_CODING_AGENT_DIR` likewise, or a test's pi writes to the developer's own pi folder.
   */
  for (const name of [
    "OPENCODE_CONFIG_DIR",
    "OPENCODE_CONFIG_CONTENT",
    "CLAUDE_CONFIG_DIR",
    "PI_CODING_AGENT_DIR",
  ]) {
    delete env[name];
  }
  /**
   * The Agent Runtime detection variables stay out too (`runtime/skill-prefix.ts`): a suite run
   * from inside an OpenCode or Claude session would otherwise detect that session and format
   * skill invocations in its syntax, and runtime-dependent tests would disagree with a
   * clean-machine run. `MATE_AGENT_RUNTIME` is covered by the `MATE_*` deletion above.
   */
  for (const name of [
    "OPENCODE",
    "OPENCODE_SESSION_ID",
    "CLAUDECODE",
    "CODEX_THREAD_ID",
    "CODEX_SESSION_ID",
    "PI_CODING_AGENT",
    "PI_SESSION_ID",
    "PI_SESSION_FILE",
  ]) {
    delete env[name];
  }
  for (const name of ["XDG_CONFIG_HOME", "XDG_DATA_HOME", "XDG_STATE_HOME", "XDG_CACHE_HOME"]) {
    delete env[name];
  }
  /**
   * The developer's login shell stays out too: `ZDOTDIR` would place shell startup files outside
   * the temporary HOME, and a zsh or bash `SHELL` makes `mate install` ask about tab completion.
   */
  delete env.ZDOTDIR;
  env.SHELL = "/bin/sh";
  /**
   * Git's system configuration and the runner's Git variables stay out too: a system
   * `core.hooksPath` silences the fixtures' hooks, and Mate's Git calls are tested to set these.
   */
  env.GIT_CONFIG_NOSYSTEM = "1";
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
    /** No connection list means a local runtime, which needs nothing from HOME. */
    return undefined;
  }
}
