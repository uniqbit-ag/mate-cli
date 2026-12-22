import { buildCompanionGuidance, declaredGuidance } from "./companion-guidance";
import { hasLaunchEnvironment } from "./env";
import { readFrictionSwitch } from "./friction-switch";
import { readCompanionPolicy } from "./policy";
import { resolveProjection } from "./projection";
import { umbrellaChildrenBlock } from "./umbrella-children";

/** Null for a managed session, whose launch injects the guidance itself. */
export function buildProjectedGuidance(
  env: Record<string, string | undefined> = process.env,
  cwd: string = process.cwd(),
): string | null {
  if (hasLaunchEnvironment(env)) return null;

  const projection = resolveProjection(cwd);
  if (!projection) return null;

  const policy = readCompanionPolicy(projection.companionPath);
  const guidance = buildCompanionGuidance(
    {
      companionPath: projection.companionPath,
      repository: { id: projection.repositoryId, path: projection.repositoryPath },
      capabilities: policy.enabledCapabilities.map((name) => ({ name })),
      secretGuardrails: policy.secrets.guardrails,
      ...declaredGuidance(projection.companionPath),
    },
    { wrapperBinPath: projection.wrapperBinPath, friction: readFrictionSwitch(env.HOME) },
  );
  const children = umbrellaChildrenBlock(projection.repositoryPath);
  return children ? `${guidance}\n\n${children}` : guidance;
}
