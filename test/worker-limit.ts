/** Default cap; `TEST_WORKERS` lowers it so several agents can share one machine. */
export const defaultMaxWorkers = 8;

/** `TEST_WORKERS` when it is a positive integer, else undefined. */
export function workerOverride(vars: NodeJS.ProcessEnv = process.env): number | undefined {
  const value = vars.TEST_WORKERS?.trim() ?? "";
  return /^[1-9]\d*$/.test(value) ? Number(value) : undefined;
}

/** Worker count from `TEST_WORKERS` when it is a positive integer, else the default. */
export function maxWorkers(vars: NodeJS.ProcessEnv = process.env): number {
  return workerOverride(vars) ?? defaultMaxWorkers;
}
