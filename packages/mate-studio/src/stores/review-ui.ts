import { create } from "zustand";

export const REVIEWED_KEY = "mate-studio-reviewed:v1";

export interface ReviewedVersion {
  token: string;
  content: string;
  /** Epoch milliseconds of the mark. */
  at: number;
}

type Marks = Record<string, ReviewedVersion>;

export const reviewKey = (companion: string, path: string) => `${companion}:${path}`;

function readStored(): Marks {
  try {
    const stored = JSON.parse(localStorage.getItem(REVIEWED_KEY) ?? "{}") as unknown;
    return stored && typeof stored === "object" ? (stored as Marks) : {};
  } catch {
    return {};
  }
}

function merge(a: Marks, b: Marks): Marks {
  const merged = { ...a };
  for (const [key, mark] of Object.entries(b)) {
    if (!merged[key] || merged[key].at < mark.at) merged[key] = mark;
  }
  return merged;
}

function writeStored(marks: Marks): Marks {
  let kept = marks;
  for (;;) {
    try {
      localStorage.setItem(REVIEWED_KEY, JSON.stringify(kept));
      return kept;
    } catch (error) {
      const keys = Object.keys(kept);
      if (!(error instanceof DOMException && error.name === "QuotaExceededError") || !keys.length) {
        return kept;
      }
      const oldest = keys.reduce((a, b) => (kept[a]!.at <= kept[b]!.at ? a : b));
      const { [oldest]: _dropped, ...rest } = kept;
      kept = rest;
    }
  }
}

interface ReviewUiState {
  reviewed: Readonly<Marks>;
  hydrate(): void;
  markReviewed(companion: string, path: string, file: { token: string; content: string }): void;
  prune(companion: string, keep: (path: string) => boolean): void;
}

export const useReviewUi = create<ReviewUiState>((set, get) => ({
  reviewed: {},
  hydrate: () => set({ reviewed: merge(get().reviewed, readStored()) }),
  markReviewed: (companion, path, file) => {
    const mark = { token: file.token, content: file.content, at: Date.now() };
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
