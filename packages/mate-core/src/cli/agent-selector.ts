import { selectOne, type SelectOneOptions } from "../lib/components/select-one";
import { TRIAGE_AGENT_NAMES, type FoundAgent } from "../lib/triage/launch";

/** `--version` lines carry extra text (`2.1.0 (Claude Code)`); show the number alone. */
function agentLabel(found: FoundAgent): string {
  const name = TRIAGE_AGENT_NAMES[found.agent];
  const version = found.version?.match(/\d+\.\d+\S*/)?.[0];
  return version ? `${name} ${version}` : name;
}

/** Asks which installed agent `mate triage` starts; null when cancelled. */
export function selectAgent(
  agents: FoundAgent[],
  options: SelectOneOptions = {},
): Promise<FoundAgent | null> {
  return selectOne(
    agents,
    {
      name: "Agent selector",
      title: "Several agents are installed — pick one",
      toItem: (found) => ({ key: found.agent, label: agentLabel(found) }),
    },
    options,
  );
}
