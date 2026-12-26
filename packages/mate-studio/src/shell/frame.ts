import { useMutation, useQueryClient } from "@tanstack/react-query";
import {
  SHARED_VIEWS,
  type StudioMode,
  type StudioView,
  viewsFor,
} from "@uniqbit/mate-core/studio";

import type { IconName } from "../components/icon";
import type { StudioSearch } from "../lib/search";
import { afterRefresh } from "../lib/studio-queries";
import { getShell } from "../server/shell";

const MODE_ORDER: readonly StudioView[] = [
  "dashboard",
  "chat",
  "work",
  "workflow",
  "skills",
  "mcp",
  "getting-started",
];
const LIBRARY_ORDER: readonly StudioView[] = ["specs", "vault", "graph"];
const INSIGHTS_ORDER: readonly StudioView[] = ["friction", "reports"];

export const VIEW_ICONS: Record<StudioView, IconName> = {
  dashboard: "home",
  chat: "chat",
  work: "tray",
  workflow: "flow",
  "getting-started": "doc",
  skills: "spark",
  mcp: "plug",
  specs: "doc",
  vault: "folder",
  reports: "chart",
  friction: "alert",
  graph: "graph",
};

function inOrder(views: readonly StudioView[], order: readonly StudioView[]): StudioView[] {
  const rank = (view: StudioView) => (order.includes(view) ? order.indexOf(view) : order.length);
  return views.toSorted((a, b) => rank(a) - rank(b));
}

export function modeViews(mode: StudioMode, chat = false): StudioView[] {
  const offered = viewsFor(mode, { chat }).filter((view) => !SHARED_VIEWS.includes(view));
  return inOrder(offered, MODE_ORDER);
}

export function libraryViews(): StudioView[] {
  return inOrder(
    SHARED_VIEWS.filter((view) => !INSIGHTS_ORDER.includes(view)),
    LIBRARY_ORDER,
  );
}

export function insightViews(): StudioView[] {
  return inOrder(
    SHARED_VIEWS.filter((view) => INSIGHTS_ORDER.includes(view)),
    INSIGHTS_ORDER,
  );
}

export function companionName(companionPath: string): string {
  const segments = companionPath.split(/[\\/]+/).filter(Boolean);
  return segments[segments.length - 1] ?? companionPath;
}

export function useRefresh(search: StudioSearch) {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: () => getShell({ data: { ...search, refresh: true } }),
    onSuccess: () => afterRefresh(queryClient, search.companion),
  });
}
