import {
  TERMINAL_COLLAPSED_KEY,
  TERMINAL_MAX_WIDTH_RATIO,
  TERMINAL_MIN_WIDTH,
  TERMINAL_WIDTH_KEY,
} from "../terminal/keys";
import type { TerminalViewing } from "../terminal/terminal-client";
import { create } from "zustand";

export const NARROW_FRAME = "(max-width: 1200px)";
export const TERMINAL_COLLAPSED_ATTRIBUTE = "data-terminal-collapsed";
export const TERMINAL_WIDTH_PROPERTY = "--terminal-width";

export interface TerminalController {
  startWorkset(id: string): void;
  attach(sessionId: string): void;
  runAction(task: { action: string; subject: string; agents: string[] }): void;
}

interface TerminalUiState {
  collapsed: boolean;
  drawerOpen: boolean;
  viewing: TerminalViewing | null;
  controller: TerminalController | null;
  /** The workspace view (`<service>/<view>`) shown now; it holds the sidebar collapsed. */
  workspace: string | null;
  released: string[];
  setCollapsed(collapsed: boolean): void;
  setDrawerOpen(open: boolean): void;
  setWidth(px: number, save: boolean): void;
  setViewing(viewing: TerminalViewing | null): void;
  register(controller: TerminalController | null): void;
  setWorkspace(view: string | null): void;
  /** Expands the sidebar a workspace view holds collapsed; a remembered collapse is undone too. */
  release(view: string): void;
  /** Expands the sidebar, or opens the drawer below the side-by-side breakpoint. */
  reveal(): void;
}

export function heldBy(workspace: string | null, released: readonly string[]): string | null {
  return workspace && !released.includes(workspace) ? workspace : null;
}

function clampWidth(px: number): number {
  return Math.round(
    Math.max(TERMINAL_MIN_WIDTH, Math.min(px, window.innerWidth * TERMINAL_MAX_WIDTH_RATIO)),
  );
}

function save(key: string, value: string): void {
  try {
    localStorage.setItem(key, value);
  } catch {}
}

export const useTerminalUi = create<TerminalUiState>((set, get) => ({
  collapsed: false,
  drawerOpen: false,
  viewing: null,
  controller: null,
  workspace: null,
  released: [],
  setCollapsed: (collapsed) => {
    document.documentElement.toggleAttribute(TERMINAL_COLLAPSED_ATTRIBUTE, collapsed);
    save(TERMINAL_COLLAPSED_KEY, String(collapsed));
    set({ collapsed });
  },
  setDrawerOpen: (drawerOpen) => set({ drawerOpen }),
  setWidth: (px, persist) => {
    const width = clampWidth(px);
    document.documentElement.style.setProperty(TERMINAL_WIDTH_PROPERTY, `${width}px`);
    if (persist) save(TERMINAL_WIDTH_KEY, String(width));
  },
  setViewing: (viewing) => {
    if (viewing) {
      document.documentElement.setAttribute(
        "data-agent-viewed",
        viewing.kind === "agent" ? viewing.agent : "pending",
      );
    } else document.documentElement.removeAttribute("data-agent-viewed");
    set({ viewing });
  },
  register: (controller) => set({ controller }),
  setWorkspace: (workspace) => set({ workspace }),
  release: (view) => {
    if (get().collapsed) get().setCollapsed(false);
    if (!get().released.includes(view)) set({ released: [...get().released, view] });
  },
  reveal: () => {
    const held = heldBy(get().workspace, get().released);
    if (held) get().release(held);
    if (get().collapsed) get().setCollapsed(false);
    if (window.matchMedia?.(NARROW_FRAME).matches) set({ drawerOpen: true });
  },
}));

export const TERMINAL_PREPAINT_SCRIPT = `(function () {
  try {
    var width = parseInt(localStorage.getItem(${JSON.stringify(TERMINAL_WIDTH_KEY)}) || "", 10);
    if (width > 0) document.documentElement.style.setProperty(${JSON.stringify(TERMINAL_WIDTH_PROPERTY)}, Math.round(Math.max(${TERMINAL_MIN_WIDTH}, Math.min(width, window.innerWidth * ${TERMINAL_MAX_WIDTH_RATIO}))) + "px");
    if (localStorage.getItem(${JSON.stringify(TERMINAL_COLLAPSED_KEY)}) === "true") {
      document.documentElement.setAttribute(${JSON.stringify(TERMINAL_COLLAPSED_ATTRIBUTE)}, "");
    }
  } catch (error) {
    /* a blocked web store only costs the preference, never the page */
  }
})();`;
