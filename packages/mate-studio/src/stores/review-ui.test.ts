import { beforeEach, describe, expect, it } from "bun:test";

await import("../../test/dom");

const { REVIEWED_KEY, reviewKey, useReviewUi } = await import("./review-ui");

const file = (token: string) => ({ token, content: `# ${token}` });
const stored = () => Object.keys(JSON.parse(localStorage.getItem(REVIEWED_KEY) ?? "{}"));

beforeEach(() => {
  localStorage.clear();
  useReviewUi.setState({ reviewed: {} });
});

describe("the reviewed marks", () => {
  it("keeps a mark another tab wrote meanwhile", () => {
    useReviewUi.getState().hydrate();
    // Another tab marks proposal.md after this tab loaded.
    localStorage.setItem(
      REVIEWED_KEY,
      JSON.stringify({ [reviewKey("c1", "a/proposal.md")]: { ...file("p1"), at: 1 } }),
    );
    useReviewUi.getState().markReviewed("c1", "a/design.md", file("d1"));
    expect(stored().toSorted()).toEqual([
      reviewKey("c1", "a/design.md"),
      reviewKey("c1", "a/proposal.md"),
    ]);
  });

  it("keeps marks made in this page when the stored ones are loaded again", () => {
    useReviewUi.getState().markReviewed("c1", "a/design.md", file("d1"));
    localStorage.clear();
    useReviewUi.getState().hydrate();
    expect(Object.keys(useReviewUi.getState().reviewed)).toEqual([reviewKey("c1", "a/design.md")]);
  });

  it("drops the oldest marks when the web store is full", () => {
    const real = globalThis.localStorage;
    const items = new Map<string, string>();
    // A web store that holds at most 160 characters per item.
    Object.defineProperty(globalThis, "localStorage", {
      configurable: true,
      value: {
        getItem: (key: string) => items.get(key) ?? null,
        setItem: (key: string, value: string) => {
          if (value.length > 160) throw new DOMException("full", "QuotaExceededError");
          items.set(key, value);
        },
      },
    });
    try {
      useReviewUi.getState().markReviewed("c1", "a/one.md", file("1"));
      useReviewUi.getState().markReviewed("c1", "a/two.md", file("2"));
      useReviewUi.getState().markReviewed("c1", "a/three.md", file("3"));
    } finally {
      Object.defineProperty(globalThis, "localStorage", { configurable: true, value: real });
    }
    const stored = () => Object.keys(JSON.parse(items.get(REVIEWED_KEY) ?? "{}"));
    expect(stored()).toContain(reviewKey("c1", "a/three.md"));
    expect(stored()).not.toContain(reviewKey("c1", "a/one.md"));
  });

  it("drops a companion's marks of files no change holds, and no other companion's", () => {
    useReviewUi.getState().markReviewed("c1", "a/proposal.md", file("p"));
    useReviewUi.getState().markReviewed("c1", "gone/proposal.md", file("g"));
    useReviewUi.getState().markReviewed("c2", "gone/proposal.md", file("o"));
    useReviewUi.getState().prune("c1", (path) => path.startsWith("a/"));
    expect(stored().toSorted()).toEqual([
      reviewKey("c1", "a/proposal.md"),
      reviewKey("c2", "gone/proposal.md"),
    ]);
  });
});
