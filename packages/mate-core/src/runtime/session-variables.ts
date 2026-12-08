import { MATE_ENV } from "./env-names";
import { PROJECTION_ENV_NAMES } from "./projection";
import { AGENT_RUNTIME_ENV } from "./skill-prefix";

/** Set by a managed launch beside the `MATE_ENV` names; it has none of its own. */
const OPENSPEC_ENABLED = "MATE_OPENSPEC_ENABLED";

/**
 * Every variable a managed launch or an activation sets for a companion session,
 * except the guidance payload (masked, never restored): the `MATE_ENV` names, the
 * projected paths (`PROJECTION_ENV_NAMES`, which include `GRAPHIFY_OUT`), the
 * OpenSpec switch and the Agent Runtime name. A test runs a real launch's environment
 * against this list, so a variable added there cannot be forgotten here.
 */
export const SESSION_VARIABLES: readonly string[] = [
  ...new Set([
    ...Object.values(MATE_ENV).filter((name) => name !== MATE_ENV.guidanceJson),
    ...Object.values(PROJECTION_ENV_NAMES),
    OPENSPEC_ENABLED,
    // An activation sets it for its shells; leaving it behind would name the wrong runtime.
    AGENT_RUNTIME_ENV,
  ]),
];
