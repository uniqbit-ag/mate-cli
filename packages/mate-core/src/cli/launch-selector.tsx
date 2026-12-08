/** @jsxRuntime automatic */
/** @jsxImportSource react */
export const LAUNCH_TARGETS = ["claude", "opencode", "pi"] as const;
export type LaunchTarget = (typeof LAUNCH_TARGETS)[number];
