import { useEffect } from "react";

import { copyText } from "../stores/page-ui";

/**
 * One delegated handler for the views' copy controls, so a long list needs no handler per
 * row: `data-copy` copies its text, `data-copy-label` names it in the confirmation.
 */
export function useStudioClicks(): void {
  useEffect(() => {
    const click = (event: MouseEvent) => {
      const target = event.target as Element | null;
      if (!target?.closest) return;
      const copy = target.closest("[data-copy]");
      if (copy) {
        const text = copy.getAttribute("data-copy");
        if (text) copyText(text, copy.getAttribute("data-copy-label") || "prompt");
      }
    };
    document.addEventListener("click", click);
    return () => document.removeEventListener("click", click);
  }, []);
}
