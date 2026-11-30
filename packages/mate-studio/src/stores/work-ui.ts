import type { StudioWorkCard, WorkActionId } from "@uniqbit/mate-core/studio";
import { create } from "zustand";
import { createJSONStorage, persist } from "zustand/middleware";

export interface WorkDialog {
  kind: WorkActionId;
  workset: string;
}

interface WorkUiState {
  drafts: Record<string, string>;
  setDraft(companion: string, text: string): void;
  dialog: WorkDialog | null;
  open(dialog: WorkDialog): void;
  close(): void;
  /** The card as a confirmed action found it; it takes focus once the payload shows it changed. */
  focusAfter: StudioWorkCard | null;
  acted(card: StudioWorkCard): void;
  focused(): void;
  expanded: Record<string, boolean>;
  toggle(workset: string): void;
}

export const useWorkUi = create<WorkUiState>()(
  persist(
    (set) => ({
      drafts: {},
      setDraft: (companion, text) =>
        set((state) => ({ drafts: { ...state.drafts, [companion]: text } })),
      dialog: null,
      open: (dialog) => set({ dialog, focusAfter: null }),
      close: () => set({ dialog: null }),
      focusAfter: null,
      acted: (card) => set({ dialog: null, focusAfter: card }),
      focused: () => set({ focusAfter: null }),
      expanded: {},
      toggle: (workset) =>
        set((state) => ({ expanded: { ...state.expanded, [workset]: !state.expanded[workset] } })),
    }),
    {
      name: "mate.work.drafts",
      storage: createJSONStorage(() => sessionStorage),
      partialize: ({ drafts }) => ({ drafts }),
    },
  ),
);
