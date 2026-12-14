import type { MdNode } from "@uniqbit/mate-core/studio";

import { cn } from "../../lib/cn";
import { type DiffLine, type DiffRow, foldUnchanged } from "../../lib/line-diff";
import type { ReviewedVersion } from "../../stores/review-ui";
import type { ReaderView } from "./artifacts";
import { MarkdownView } from "../vault/markdown-view";

/** A line's identity in the diff; a folded run takes the key of the line after it. */
const rowKey = (row: DiffRow | undefined) =>
  !row || row.kind === "skip"
    ? "end"
    : `${row.kind}-${row.kind === "added" ? "" : row.old}-${row.kind === "removed" ? "" : row.new}`;

const SIGN = { same: " ", removed: "−", added: "+" } as const;

const LINE_TONE = {
  same: "",
  removed: "bg-[color-mix(in_srgb,var(--bad)_16%,transparent)]",
  added: "bg-[color-mix(in_srgb,var(--accent)_16%,transparent)]",
} as const;

/** The artifact's raw lines against the reviewed version, unchanged runs folded, as in a review. */
function changes(reviewed: ReviewedVersion | undefined, diff: DiffLine[] | null) {
  if (!reviewed || !diff) {
    return (
      <p className="m-0 text-sm text-muted">
        Not reviewed yet. Mark it reviewed after your review; from then on this tab shows every
        change made to it.
      </p>
    );
  }
  const since = new Date(reviewed.at).toLocaleString();
  if (diff.every((line) => line.kind === "same")) {
    return <p className="m-0 text-sm text-muted">No changes since your review ({since}).</p>;
  }
  return (
    <div className="grid gap-2">
      <p className="m-0 text-xs text-muted">Changes since your review ({since})</p>
      <div
        className="overflow-x-auto rounded-control border border-rule font-mono text-xs leading-5"
        data-diff
      >
        {foldUnchanged(diff).map((row, index, rows) =>
          row.kind === "skip" ? (
            <div
              key={`skip-${rowKey(rows[index + 1])}`}
              className="bg-surface-soft px-3 py-0.5 text-muted"
            >
              ⋯ {row.count} unchanged {row.count === 1 ? "line" : "lines"}
            </div>
          ) : (
            <div
              key={rowKey(row)}
              className={cn(
                "grid grid-cols-[2.5rem_2.5rem_1.25rem_minmax(0,1fr)]",
                LINE_TONE[row.kind],
              )}
              data-diff-line={row.kind}
            >
              <span className="pr-2 text-right text-muted select-none">
                {row.kind === "added" ? "" : row.old}
              </span>
              <span className="pr-2 text-right text-muted select-none">
                {row.kind === "removed" ? "" : row.new}
              </span>
              <span className="text-center select-none">{SIGN[row.kind]}</span>
              <span className="pr-3 break-words whitespace-pre-wrap">{row.text || " "}</span>
            </div>
          ),
        )}
      </div>
    </div>
  );
}

/** The reader's body: the artifact as it is now, its changes since review, or why neither shows. */
export function ReaderBody({
  view,
  open,
  pending,
  removed,
  reviewed,
  diff,
}: {
  view: ReaderView;
  open: { markdown?: MdNode[] } | undefined;
  pending: boolean;
  removed: boolean;
  reviewed: ReviewedVersion | undefined;
  diff: DiffLine[] | null;
}) {
  if (removed) {
    return (
      <p className="m-0 text-sm text-warn" role="status">
        This artifact no longer exists.
      </p>
    );
  }
  if (!open) {
    return (
      <p className="m-0 text-sm text-muted">
        {pending ? "Loading…" : "The file could not be read."}
      </p>
    );
  }
  if (view === "changes") return changes(reviewed, diff);
  return (
    <div className="prose-panel">
      <MarkdownView nodes={open.markdown ?? []} />
    </div>
  );
}
