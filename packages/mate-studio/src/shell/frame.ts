import { useMutation, useQueryClient } from "@tanstack/react-query";
import {
  SHARED_VIEWS,
  type StudioMode,
  type StudioView,
  viewsFor,
} from "@uniqbit/mate-core/studio";

import type { IconName } from "../components/icon";
import type { StudioSearch } from "../lib/search";
import { useMediaQuery } from "../lib/use-media-query";
import { afterRefresh } from "../lib/studio-queries";
import { getShell } from "../server/shell";
import { NARROW_FRAME, useTerminalUi } from "../stores/terminal-ui";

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
const INSIGHTS_ORDER: readonly StudioView[] = ["usage", "friction", "reports"];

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
  usage: "chart",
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

const narrowFrame = (): boolean => window.matchMedia(NARROW_FRAME).matches;

/** Whether the terminal is a drawer; false on the server. */
export function useNarrowFrame(): boolean {
  return useMediaQuery(NARROW_FRAME);
}

function focusDrawer(): void {
  requestAnimationFrame(() => document.getElementById("terminal-drawer-close")?.focus());
}

export function toggleTerminal(): void {
  const ui = useTerminalUi.getState();
  if (!narrowFrame()) return ui.setCollapsed(!ui.collapsed);
  ui.setDrawerOpen(!ui.drawerOpen);
  if (!ui.drawerOpen) focusDrawer();
}

export function openTerminal(): void {
  useTerminalUi.getState().reveal();
  if (narrowFrame()) focusDrawer();
}
