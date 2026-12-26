import path from "node:path";

import type { ProjectionTarget, SetupContext } from "./plugin";

/** Throws for a `working` pass without a Working Repository in scope; never falls back to the companion. */
export function projectionTarget(ctx: SetupContext): ProjectionTarget {
  const target = ctx.target ?? "companion";
  if (target === "working" && !ctx.repoPath) {
    throw new Error(
      "a working-target reconcile needs a Working Repository in scope; none was supplied",
    );
  }
  return target;
}

/** The absolute Working Repository path a rendered document is addressed by; throws when none is in scope. */
export function projectionRepoRoot(ctx: SetupContext): string {
  const target = projectionTarget(ctx);
  if (!ctx.repoPath) {
    throw new Error(
      `a ${target}-target render needs a Working Repository in scope to address its documents by; none was supplied`,
    );
  }
  return path.resolve(ctx.repoPath);
}

/** The root a Runtime Surface writes into: the companion. Throws for a working-target pass. */
export function surfaceRoot(ctx: SetupContext): string {
  if (projectionTarget(ctx) === "working") {
    throw new Error("a working-target reconcile renders its documents; it writes no surface root");
  }
  return ctx.companionPath;
}
