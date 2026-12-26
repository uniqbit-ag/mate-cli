import { buildOpenCodeGuidance, declaredGuidance } from "../runtime/companion-guidance";
import { MATE_ENV } from "../runtime/env-names";
import { readFrictionSwitch } from "../runtime/friction-switch";
import { parseGuidanceContent, type MateGuidanceFile } from "../runtime/guidance";
import { readCompanionPolicy } from "../runtime/policy";
import { resolveProjection } from "../runtime/projection";

/**
 * `null` guidance with no errors is the inert case — no companion resolves, so
 * the plugin contributes nothing. Errors are startup failures: a payload that
 * does not parse, or projected guidance that cannot be built.
 */
export interface OpenCodeGuidanceResolution {
  guidance: MateGuidanceFile | null;
  errors: string[];
}

/**
 * The OpenCode guidance payload, from the launch environment when Mate started
 * the session and from the Projection Root otherwise.
 */
export function resolveOpenCodeGuidance(
  env: Record<string, string | undefined> = process.env,
  cwd: string = process.cwd(),
): OpenCodeGuidanceResolution {
  const raw = env[MATE_ENV.guidanceJson];
  if (raw?.trim()) {
    const { guidance, errors } = parseGuidanceContent(raw);
    return { guidance: errors.length > 0 ? null : guidance, errors };
  }

  const projection = resolveProjection(cwd);
  if (!projection || projection.borrowedFrom) return { guidance: null, errors: [] };

  const policy = readCompanionPolicy(projection.companionPath);
  const guidance = buildOpenCodeGuidance(
    policy.enabledCapabilities.map((name) => ({ name })),
    {
      secretGuardrails: policy.secrets.guardrails,
      friction: readFrictionSwitch(env.HOME),
      ...declaredGuidance(projection.companionPath),
    },
  );
  return { guidance: guidance.errors.length > 0 ? null : guidance, errors: guidance.errors };
}
