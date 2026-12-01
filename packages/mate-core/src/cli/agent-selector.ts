import { selectOne } from "../lib/components/select-one";
import { TRIAGE_AGENT_NAMES, type FoundAgent } from "../lib/triage/launch";

/** `--version` lines carry extra text (`2.1.0 (Claude Code)`); show the number alone. */
export function agentLabel(found: FoundAgent): string {
  const name = TRIAGE_AGENT_NAMES[found.agent];
  const version = found.version?.match(/\d+\.\d+\S*/)?.[0];
  return version ? `${name} ${version}` : name;
}

export function selectAgent(agents: FoundAgent[]): Promise<FoundAgent | null> {
  return selectOne(agents, {
    title: "Several agents are installed — pick one",
    toItem: (found) => ({ key: found.agent, label: agentLabel(found) }),
  });
}
