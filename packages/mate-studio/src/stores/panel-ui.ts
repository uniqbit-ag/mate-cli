import { PANEL_WIDE_STORAGE_KEY } from "../shell/prepaint";
import { create } from "zustand";

interface PanelUiState {
  /** The viewer widened the slide-over panel; remembered in this browser. */
  wide: boolean;
  /** Reads the choice the pre-paint script already applied as `data-panel-wide`. */
  hydrate(): void;
  toggleWide(): void;
}

export const usePanelUi = create<PanelUiState>((set, get) => ({
  wide: false,
  hydrate: () => set({ wide: document.documentElement.hasAttribute("data-panel-wide") }),
  toggleWide: () => {
    const wide = !get().wide;
    document.documentElement.toggleAttribute("data-panel-wide", wide);
    try {
      localStorage.setItem(PANEL_WIDE_STORAGE_KEY, wide ? "1" : "0");
    } catch {
      /* a blocked web store only costs the preference */
    }
    set({ wide });
  },
}));
