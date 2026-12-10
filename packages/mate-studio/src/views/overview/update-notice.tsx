import type { StudioChange } from "@uniqbit/mate-core/studio";
import { useState } from "react";
import { flushSync } from "react-dom";

import { Icon } from "../../components/icon";
import { Button } from "../../components/ui/button";
import type { ReaderView } from "./artifacts";
import { changeFileName } from "./change-group";

/**
 * Names the reviewed artifacts, other than the one being read, that changed since the review, and
 * offers their changes. Dismissing hides it until the set of changed artifacts moves.
 */
export function UpdateNotice({
  change,
  changed,
  reading,
  onRead,
}: {
  change: StudioChange;
  changed: ReadonlySet<string>;
  reading: string | null;
  onRead: (path: string, view: ReaderView) => void;
}) {
  const [dismissed, setDismissed] = useState("");
  const paths = [...changed].filter((path) => path !== reading).toSorted();
  const key = paths.join("\n");
  if (paths.length === 0 || key === dismissed) return null;
  const names = paths.map((path) => changeFileName(change, path).replace(/\.md$/, ""));
  // Both actions can remove the notice under focus; focus moves to what comes next.
  const showChanges = () => {
    flushSync(() => onRead(paths[0]!, "changes"));
    document.querySelector<HTMLElement>("[data-reader-view=changes]")?.focus();
  };
  const dismiss = () => {
    document.getElementById("side-panel-close")?.focus();
    setDismissed(key);
  };
  return (
    <div
      className="sticky bottom-0 mt-auto flex items-center gap-2 border-t border-accent bg-[color-mix(in_srgb,var(--accent)_14%,var(--surface))] px-5 py-2.5 text-sm"
      role="status"
      data-update-notice
    >
      <Icon name="refresh" className="flex-none text-accent" />
      <span className="mr-auto min-w-0 truncate">
        <strong className="font-semibold">{names.join(", ")}</strong> changed since your review
      </span>
      <Button size="sm" variant="primary" onClick={showChanges}>
        Show changes
      </Button>
      <Button size="sm" variant="ghost" aria-label="Dismiss" onClick={dismiss}>
        <Icon name="close" />
      </Button>
    </div>
  );
}
