import type { WorkActionId } from "@uniqbit/mate-core/studio";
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
      open: (dialog) => set({ dialog }),
      close: () => set({ dialog: null }),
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
