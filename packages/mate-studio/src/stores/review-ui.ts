import { create } from "zustand";

// Versioned: a later shape gets a new key, and old marks are ignored.
const REVIEWED_KEY = "mate-studio-reviewed:v1";

/** The version of an artifact the viewer marked reviewed. */
export interface ReviewedVersion {
  token: string;
  content: string;
  /** Epoch milliseconds of the mark. */
  at: number;
}

/** The key of one companion file in the reviewed map. */
export const reviewKey = (companion: string, path: string) => `${companion}:${path}`;

interface ReviewUiState {
  /** By `reviewKey`; kept in this browser, so it outlives reloads but not the browser profile. */
  reviewed: Readonly<Record<string, ReviewedVersion>>;
  hydrate(): void;
  markReviewed(companion: string, path: string, file: { token: string; content: string }): void;
}

export const useReviewUi = create<ReviewUiState>((set, get) => ({
  reviewed: {},
  hydrate: () => {
    try {
      const stored = JSON.parse(localStorage.getItem(REVIEWED_KEY) ?? "{}") as unknown;
      if (stored && typeof stored === "object") {
        set({ reviewed: stored as Record<string, ReviewedVersion> });
      }
    } catch {
      /* an unreadable or blocked web store only costs the marks */
    }
  },
  markReviewed: (companion, path, file) => {
    const reviewed = {
      ...get().reviewed,
      [reviewKey(companion, path)]: { token: file.token, content: file.content, at: Date.now() },
    };
    try {
      localStorage.setItem(REVIEWED_KEY, JSON.stringify(reviewed));
    } catch {
      /* a full or blocked web store keeps the mark for this page only */
    }
    set({ reviewed });
  },
}));
