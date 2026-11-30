/** Default cap; `TEST_WORKERS` lowers it so several agents can share one machine. */
export const defaultMaxWorkers = 8;

/** Worker count from `TEST_WORKERS` when it is a positive integer, else the default. */
export function maxWorkers(env: NodeJS.ProcessEnv = process.env): number {
  const value = env.TEST_WORKERS?.trim() ?? "";
  return /^[1-9]\d*$/.test(value) ? Number(value) : defaultMaxWorkers;
}
