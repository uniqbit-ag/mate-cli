import { VAULT_TREE_STORAGE_KEY } from "../shell/prepaint";
import { create } from "zustand";

interface VaultUiState {
  treeHidden: boolean;
  latestGeneration: number | null;
  dirty: boolean;
  hydrate(): void;
  toggleTree(): void;
  setGeneration(generation: number): void;
  setDirty(dirty: boolean): void;
}

export const useVaultUi = create<VaultUiState>((set, get) => ({
  treeHidden: false,
  latestGeneration: null,
  dirty: false,
  hydrate: () =>
    set({ treeHidden: document.documentElement.getAttribute("data-vault-tree") === "hidden" }),
  toggleTree: () => {
    const treeHidden = !get().treeHidden;
    if (treeHidden) document.documentElement.setAttribute("data-vault-tree", "hidden");
    else document.documentElement.removeAttribute("data-vault-tree");
    try {
      localStorage.setItem(VAULT_TREE_STORAGE_KEY, treeHidden ? "hidden" : "shown");
    } catch {}
    set({ treeHidden });
  },
  setGeneration: (generation) =>
    set((state) => ({
      latestGeneration: Math.max(generation, state.latestGeneration ?? generation),
    })),
  setDirty: (dirty) => set({ dirty }),
}));
