import { PROMPT_AGENT_LABELS, type PromptAgent } from "@uniqbit/mate-core/studio";

import { Icon } from "./icon";

const AGENTS = Object.keys(PROMPT_AGENT_LABELS) as PromptAgent[];

export function CopyPrompts({
  action,
  label,
  subject,
  prompts,
  className,
}: {
  action: string;
  label: string;
  subject: string;
  prompts: Partial<Record<PromptAgent, string>>;
  className: string;
}) {
  return AGENTS.filter((agent) => prompts[agent]).map((agent) => {
    const runtime = PROMPT_AGENT_LABELS[agent];
    return (
      <button
        key={agent}
        type="button"
        className={className}
        data-copy-prompt={action}
        data-copy={prompts[agent]}
        data-copy-label={`${label} prompt for ${runtime}`}
        aria-label={`${label} prompt for ${runtime}: copy for ${subject}`}
      >
        <Icon name="copy" className="size-3.5" />
        {label} prompt for {runtime}
      </button>
    );
  });
}
