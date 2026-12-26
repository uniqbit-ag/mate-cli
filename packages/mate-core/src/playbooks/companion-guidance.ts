import {
  buildCompanionGuidance as buildCompanionGuidanceWith,
  declaredGuidance,
  type GuidanceContext,
} from "../runtime/companion-guidance";
import { getWrapperBinPath } from "../lib/package-paths";

/**
 * Build the merged single-string guidance: the companion-policy XML plus the
 * friction section while enabled.
 */
export function buildCompanionGuidance(
  context: GuidanceContext,
  options: { wrapperBinPath?: string; friction?: boolean } = {},
): string {
  return buildCompanionGuidanceWith(
    { ...declaredGuidance(context.companionPath), ...context },
    { wrapperBinPath: options.wrapperBinPath ?? getWrapperBinPath(), friction: options.friction },
  );
}
