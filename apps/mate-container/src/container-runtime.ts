import { spawnSync } from "node:child_process";

export const CONTAINER_RUNTIME_ENV = "MATE_CONTAINER_RUNTIME";

export function findContainerRuntime(env: NodeJS.ProcessEnv = process.env): string | null {
  const named = env[CONTAINER_RUNTIME_ENV]?.trim();
  if (named) return named;
  for (const candidate of ["podman", "docker"]) {
    const found = spawnSync(candidate, ["--version"], { stdio: "ignore" });
    if (found.status === 0) return candidate;
  }
  return null;
}

/**
 * The runtime the container test cases run in, or null to skip them. A runtime that was found
 * but whose daemon does not answer, or runs only Windows containers, is skipped with a warning; a named one, as on CI, never is.
 */
export function containerTestRuntime(env: NodeJS.ProcessEnv = process.env): string | null {
  const runtime = findContainerRuntime(env);
  if (runtime === null || env[CONTAINER_RUNTIME_ENV]?.trim()) return runtime;
  const info = spawnSync(runtime, ["info"], { encoding: "utf8", timeout: 20_000 });
  if (info.status !== 0) {
    const reason = (info.stderr || info.error?.message || `exit ${info.status}`).trim();
    console.warn(`${runtime} does not answer, so its container cases are skipped: ${reason}`);
    return null;
  }
  if (/^\s*OSType: windows\s*$/m.test(info.stdout)) {
    console.warn(`${runtime} runs Windows containers, so the Linux container cases are skipped`);
    return null;
  }
  return runtime;
}

export const TEST_BASE_IMAGE = "docker.io/library/debian:trixie-slim";
