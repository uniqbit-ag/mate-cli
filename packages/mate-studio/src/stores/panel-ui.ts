import { PANEL_WIDE_STORAGE_KEY } from "../shell/prepaint";
import { create } from "zustand";

interface PanelUiState {
  wide: boolean;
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
    } catch {}
    set({ wide });
  },
}));
