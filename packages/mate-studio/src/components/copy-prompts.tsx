import { PROMPT_TARGETS, promptName, type PromptTarget } from "@uniqbit/mate-core/studio";

import { Icon } from "./icon";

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
  prompts: Partial<Record<PromptTarget, string>>;
  className: string;
}) {
  return PROMPT_TARGETS.filter((target) => prompts[target]).map((target) => {
    const name = `${label} ${promptName(target)}`;
    return (
      <button
        key={target}
        type="button"
        className={className}
        data-copy-prompt={action}
        data-copy={prompts[target]}
        data-copy-label={name}
        aria-label={`${name}: copy for ${subject}`}
      >
        <Icon name="copy" className="size-3.5" />
        {name}
      </button>
    );
  });
}
