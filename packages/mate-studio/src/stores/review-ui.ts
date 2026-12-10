import { create } from "zustand";

// Versioned: a later shape gets a new key, and old marks are ignored.
export const REVIEWED_KEY = "mate-studio-reviewed:v1";

/** The version of an artifact the viewer marked reviewed. */
export interface ReviewedVersion {
  token: string;
  content: string;
  /** Epoch milliseconds of the mark. */
  at: number;
}

type Marks = Record<string, ReviewedVersion>;

/** The key of one companion file in the reviewed map. */
export const reviewKey = (companion: string, path: string) => `${companion}:${path}`;

function readStored(): Marks {
  try {
    const stored = JSON.parse(localStorage.getItem(REVIEWED_KEY) ?? "{}") as unknown;
    return stored && typeof stored === "object" ? (stored as Marks) : {};
  } catch {
    return {}; // an unreadable or blocked web store only costs the marks
  }
}

/** Both sides' marks; per file the later mark wins, so another tab's marks are kept. */
function merge(a: Marks, b: Marks): Marks {
  const merged = { ...a };
  for (const [key, mark] of Object.entries(b)) {
    if (!merged[key] || merged[key].at < mark.at) merged[key] = mark;
  }
  return merged;
}

/** Writes the marks; when the web store is full, drops the oldest marks until they fit. */
function writeStored(marks: Marks): Marks {
  let kept = marks;
  for (;;) {
    try {
      localStorage.setItem(REVIEWED_KEY, JSON.stringify(kept));
      return kept;
    } catch (error) {
      const keys = Object.keys(kept);
      if (!(error instanceof DOMException && error.name === "QuotaExceededError") || !keys.length) {
        return kept; // a blocked web store keeps the marks for this page only
      }
      const oldest = keys.reduce((a, b) => (kept[a]!.at <= kept[b]!.at ? a : b));
      const { [oldest]: _dropped, ...rest } = kept;
      kept = rest;
    }
  }
}

interface ReviewUiState {
  /** By `reviewKey`; kept in this browser, so it outlives reloads but not the browser profile. */
  reviewed: Readonly<Marks>;
  /** Merges the stored marks in; run on load and when another tab writes them. */
  hydrate(): void;
  markReviewed(companion: string, path: string, file: { token: string; content: string }): void;
  /** Drops the companion's marks of files no active change holds, e.g. of archived changes. */
  prune(companion: string, keep: (path: string) => boolean): void;
}

export const useReviewUi = create<ReviewUiState>((set, get) => ({
  reviewed: {},
  hydrate: () => set({ reviewed: merge(get().reviewed, readStored()) }),
  markReviewed: (companion, path, file) => {
    const mark = { token: file.token, content: file.content, at: Date.now() };
    // Re-read first, so a mark another tab wrote meanwhile is not overwritten.
    const marks = merge(get().reviewed, readStored());
    set({ reviewed: writeStored({ ...marks, [reviewKey(companion, path)]: mark }) });
  },
  prune: (companion, keep) => {
    const marks = merge(get().reviewed, readStored());
    const prefix = reviewKey(companion, "");
    const kept = Object.fromEntries(
      Object.entries(marks).filter(
        ([key]) => !key.startsWith(prefix) || keep(key.slice(prefix.length)),
      ),
    );
    if (Object.keys(kept).length === Object.keys(marks).length) return;
    set({ reviewed: writeStored(kept) });
  },
}));
