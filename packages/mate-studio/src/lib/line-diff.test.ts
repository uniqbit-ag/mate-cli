import { describe, expect, it } from "bun:test";

import { foldUnchanged, lineDiff } from "./line-diff";

const signs = (before: string, after: string) =>
  lineDiff(before, after).map(
    (line) => `${{ same: " ", removed: "-", added: "+" }[line.kind]}${line.text}`,
  );

describe("lineDiff", () => {
  it("shows an edited line as removed, then added, between unchanged lines", () => {
    expect(signs("a\nb\nc", "a\nB\nc")).toEqual([" a", "-b", "+B", " c"]);
  });

  it("numbers lines in the version they appear in", () => {
    expect(lineDiff("a\nb", "a\nx\nb")).toEqual([
      { kind: "same", text: "a", old: 1, new: 1 },
      { kind: "added", text: "x", new: 2 },
      { kind: "same", text: "b", old: 2, new: 3 },
    ]);
  });

  it("finds unchanged lines between scattered edits", () => {
    expect(signs("1\n2\n3\n4\n5", "1\n3\n4\nfour\n5\n6")).toEqual([
      " 1",
      "-2",
      " 3",
      " 4",
      "+four",
      " 5",
      "+6",
    ]);
  });

  it("is empty of changes for equal text", () => {
    expect(lineDiff("a\nb", "a\nb").every((line) => line.kind === "same")).toBe(true);
  });
});

describe("foldUnchanged", () => {
  it("keeps context around a change and folds the rest", () => {
    const before = Array.from({ length: 20 }, (_, index) => `line ${index + 1}`).join("\n");
    const after = before.replace("line 10", "line ten");
    const rows = foldUnchanged(lineDiff(before, after), 2);
    expect(rows.map((row) => (row.kind === "skip" ? `…${row.count}` : row.kind))).toEqual([
      "…7",
      "same",
      "same",
      "removed",
      "added",
      "same",
      "same",
      "…8",
    ]);
  });

  it("shows a single unchanged line between two contexts instead of folding it", () => {
    const before = Array.from({ length: 9 }, (_, index) => `${index + 1}`).join("\n");
    const after = before.replace("1", "one").replace("9", "nine");
    const rows = foldUnchanged(lineDiff(before, after), 3);
    expect(rows.some((row) => row.kind === "skip")).toBe(false);
    expect(rows).toHaveLength(11);
  });
});
