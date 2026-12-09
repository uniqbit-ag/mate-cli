import { create } from "zustand";

const PANEL_WIDE_KEY = "mate-studio-panel-wide";

interface PanelUiState {
  /** The viewer widened the slide-over panel; remembered in this browser. */
  wide: boolean;
  hydrate(): void;
  toggleWide(): void;
}

export const usePanelUi = create<PanelUiState>((set, get) => ({
  wide: false,
  hydrate: () => {
    try {
      set({ wide: localStorage.getItem(PANEL_WIDE_KEY) === "1" });
    } catch {
      /* a blocked web store only costs the preference */
    }
  },
  toggleWide: () => {
    const wide = !get().wide;
    try {
      localStorage.setItem(PANEL_WIDE_KEY, wide ? "1" : "0");
    } catch {
      /* a blocked web store only costs the preference */
    }
    set({ wide });
  },
}));
