import { PROMPT_TARGETS, promptName, type PromptTarget } from "@uniqbit/mate-core/studio";

import { Icon } from "./icon";

export function CopyPrompts({
  action,
  label,
  subject,
  prompts,
  className,
  showSubject = false,
}: {
  action: string;
  label: string;
  subject: string;
  prompts: Partial<Record<PromptTarget, string>>;
  className: string;
  showSubject?: boolean;
}) {
  return PROMPT_TARGETS.filter((target) => prompts[target]).map((target) => {
    const prompt = `${label} ${promptName(target)}`;
    const name = showSubject ? `${prompt}: ${subject}` : prompt;
    return (
      <button
        key={target}
        type="button"
        className={className}
        data-copy-prompt={action}
        data-copy={prompts[target]}
        data-copy-label={name}
        aria-label={showSubject ? `${name}: copy` : `${name}: copy for ${subject}`}
      >
        <Icon name="copy" className="size-3.5" />
        {name}
      </button>
    );
  });
}
