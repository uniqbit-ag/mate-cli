import { MATE_ENV } from "./env-names";
import { PROJECTION_ENV_NAMES } from "./projection";
import { AGENT_RUNTIME_ENV } from "./skill-prefix";

export const OPENSPEC_ENABLED = "MATE_OPENSPEC_ENABLED";

/**
 * Every variable a managed launch or an activation sets for a companion session,
 * except the guidance payload (masked, never restored): the `MATE_ENV` names, the
 * projected paths (`PROJECTION_ENV_NAMES`), the OpenSpec switch and the Agent
 * Runtime name. A test runs a real launch's environment against this list, so a
 * variable added there cannot be forgotten here.
 */
export const SESSION_VARIABLES: readonly string[] = [
  ...new Set([
    ...Object.values(MATE_ENV).filter((name) => name !== MATE_ENV.guidanceJson),
    ...Object.values(PROJECTION_ENV_NAMES),
    OPENSPEC_ENABLED,
    AGENT_RUNTIME_ENV,
  ]),
];
