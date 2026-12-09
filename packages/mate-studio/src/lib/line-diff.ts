/** One line of a diff, numbered in the version(s) it appears in. */
export type DiffLine =
  | { kind: "same"; text: string; old: number; new: number }
  | { kind: "removed"; text: string; old: number }
  | { kind: "added"; text: string; new: number };

/** A diff row: a line, or a run of unchanged lines folded away. */
export type DiffRow = DiffLine | { kind: "skip"; count: number };

// shortcut: an O(n·m) table; above this size the middle is shown as wholly replaced. Upgrade to
// Myers' algorithm if artifacts ever reach thousands of changed lines.
const MAX_CELLS = 4_000_000;

/** A line diff of `before` against `after`, removals before additions as in a review tool. */
export function lineDiff(before: string, after: string): DiffLine[] {
  const a = before.split("\n");
  const b = after.split("\n");
  let start = 0;
  while (start < a.length && start < b.length && a[start] === b[start]) start++;
  let endA = a.length;
  let endB = b.length;
  while (endA > start && endB > start && a[endA - 1] === b[endB - 1]) {
    endA--;
    endB--;
  }
  const x = a.slice(start, endA);
  const y = b.slice(start, endB);
  const out: DiffLine[] = [];
  for (let k = 0; k < start; k++) out.push({ kind: "same", text: a[k]!, old: k + 1, new: k + 1 });

  const big = x.length * y.length > MAX_CELLS;
  // lcs[i][j]: the longest common subsequence of x[i..] and y[j..].
  const lcs = big ? [] : Array.from({ length: x.length + 1 }, () => new Uint32Array(y.length + 1));
  if (!big) {
    for (let i = x.length - 1; i >= 0; i--) {
      for (let j = y.length - 1; j >= 0; j--) {
        lcs[i]![j] =
          x[i] === y[j] ? lcs[i + 1]![j + 1]! + 1 : Math.max(lcs[i + 1]![j]!, lcs[i]![j + 1]!);
      }
    }
  }
  let i = 0;
  let j = 0;
  while (i < x.length || j < y.length) {
    if (!big && i < x.length && j < y.length && x[i] === y[j]) {
      out.push({ kind: "same", text: x[i]!, old: start + i + 1, new: start + j + 1 });
      i++;
      j++;
    } else if (i < x.length && (j >= y.length || big || lcs[i + 1]![j]! >= lcs[i]![j + 1]!)) {
      out.push({ kind: "removed", text: x[i]!, old: start + i + 1 });
      i++;
    } else {
      out.push({ kind: "added", text: y[j]!, new: start + j + 1 });
      j++;
    }
  }
  for (let k = 0; k < a.length - endA; k++) {
    out.push({ kind: "same", text: a[endA + k]!, old: endA + k + 1, new: endB + k + 1 });
  }
  return out;
}

/**
 * Keeps `context` unchanged lines around each change and folds the rest into skip rows. A run
 * shorter than `MIN_FOLD` is shown: its skip row would take as much room as the lines.
 */
export function foldUnchanged(lines: DiffLine[], context = 3): DiffRow[] {
  const near = lines.map(() => false);
  lines.forEach((line, index) => {
    if (line.kind === "same") return;
    for (
      let k = Math.max(0, index - context);
      k <= Math.min(lines.length - 1, index + context);
      k++
    ) {
      near[k] = true;
    }
  });
  const rows: DiffRow[] = [];
  let run: DiffLine[] = [];
  const flush = () => {
    if (run.length >= MIN_FOLD) rows.push({ kind: "skip", count: run.length });
    else rows.push(...run);
    run = [];
  };
  lines.forEach((line, index) => {
    if (near[index]) {
      flush();
      rows.push(line);
    } else run.push(line);
  });
  flush();
  return rows;
}

const MIN_FOLD = 2;
