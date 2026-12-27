import { useQueries, useQuery, useQueryClient } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import type { StudioChange } from "@uniqbit/mate-core/studio";
import { useEffect, useEffectEvent, useMemo, useState } from "react";

import { Icon } from "../../components/icon";
import { Button } from "../../components/ui/button";
import { cn } from "../../lib/cn";
import { lineDiff } from "../../lib/line-diff";
import {
  afterVaultFileChange,
  afterVaultTreeMove,
  vaultChildrenQuery,
  vaultQuery,
} from "../../lib/studio-queries";
import { REVIEWED_KEY, reviewKey, useReviewUi } from "../../stores/review-ui";
import { useVaultUi } from "../../stores/vault-ui";
import { useFileEvents } from "../vault/vault-file";
import { changeDir, changeFileName, isChangeFile } from "./change-group";
import { ReaderBody } from "./changes-view";

const ITEM =
  "flex w-full min-w-0 items-center gap-2.5 rounded-control border-0 bg-transparent px-2 py-1 text-left text-sm text-text hover:bg-surface-soft disabled:cursor-default disabled:hover:bg-transparent";

/** What the reader shows: the artifact as it is now, or its changes since the viewer's review. */
export type ReaderView = "current" | "changes";

/** While mounted, the companion's shown vault reads refetch whenever its markdown tree moves. */
export function useFollowVaultTree(companion: string | undefined) {
  const queryClient = useQueryClient();
  const generation = useVaultUi((state) => state.latestGeneration);
  const follow = useEffectEvent(() => {
    if (companion) void afterVaultTreeMove(queryClient, companion);
  });
  useEffect(() => {
    if (generation !== null) follow();
  }, [generation]);
}

/**
 * Loads the reviewed marks this browser keeps and follows other tabs' marks. It drops the
 * companion's marks of files no listed change holds, so archived changes free their storage and a
 * later change of the same name starts unreviewed.
 */
export function useReviewedMarks(companion: string | undefined, changes: readonly StudioChange[]) {
  const hydrate = useReviewUi((state) => state.hydrate);
  const prune = useReviewUi((state) => state.prune);
  useEffect(() => {
    hydrate();
    const follow = (event: StorageEvent) => {
      if (event.key === REVIEWED_KEY) hydrate();
    };
    window.addEventListener("storage", follow);
    return () => window.removeEventListener("storage", follow);
  }, [hydrate]);
  useEffect(() => {
    if (companion) prune(companion, (path) => changes.some((change) => isChangeFile(change, path)));
  }, [companion, changes, prune]);
}

/** The change's artifacts marked reviewed whose file now holds other content than at the mark. */
export function useChangedSinceReview(
  companion: string | undefined,
  change: StudioChange,
): ReadonlySet<string> {
  const reviewed = useReviewUi((state) => state.reviewed);
  const prefix = companion ? reviewKey(companion, "") : null;
  const paths = prefix
    ? Object.keys(reviewed).flatMap((key) => {
        const path = key.slice(prefix.length);
        return key.startsWith(prefix) && isChangeFile(change, path) ? [path] : [];
      })
    : [];
  const files = useQueries({
    queries: paths.map((path) => vaultQuery(companion ?? "", { path })),
  });
  return new Set(
    paths.filter((path, index) => {
      const token = files[index]?.data?.open?.token;
      return token !== undefined && token !== reviewed[reviewKey(companion!, path)]?.token;
    }),
  );
}

const CHANGED = <span className="ml-auto text-xs font-medium text-warn">changed since review</span>;

function Check({ done }: { done: boolean }) {
  return (
    <span
      className={cn(
        "grid size-3.5 flex-none place-items-center rounded-[4px] border",
        done ? "border-accent bg-accent text-on-accent" : "border-rule bg-page",
      )}
      aria-hidden="true"
    >
      {done ? <Icon name="check" className="size-2.5 [stroke-width:2.4]" /> : null}
    </span>
  );
}

function SpecFiles({
  companion,
  dir,
  changed,
  onRead,
}: {
  companion: string;
  dir: string;
  changed: ReadonlySet<string>;
  onRead: (path: string) => void;
}) {
  const folders = useQuery(vaultChildrenQuery(companion, `${dir}/specs`));
  if (folders.isPending) return <p className="m-0 pl-8 text-xs text-muted">Listing specs…</p>;
  const specs = (folders.data?.entries ?? []).filter((entry) => entry.kind === "directory");
  if (folders.isError || specs.length === 0) {
    return (
      <p className="m-0 pl-8 text-xs text-muted">
        <Link to="/vault" search={(previous) => ({ ...previous, dir: `${dir}/specs` })}>
          Open the specs folder
        </Link>
      </p>
    );
  }
  return (
    <ul className="m-0 grid list-none gap-0.5 p-0 pl-6">
      {specs.map((entry) => (
        <li key={entry.path}>
          <button
            type="button"
            className={ITEM}
            data-artifact-file={`${entry.path}/spec.md`}
            onClick={() => onRead(`${entry.path}/spec.md`)}
          >
            <Icon name="doc" className="flex-none text-muted" />
            <span className="truncate font-mono text-xs">{entry.name}</span>
            {changed.has(`${entry.path}/spec.md`) ? CHANGED : null}
          </button>
        </li>
      ))}
    </ul>
  );
}

function artifactNote(artifact: {
  declared: boolean;
  done: boolean;
  folder: boolean;
  skipped: boolean;
}): string {
  if (artifact.declared) return artifact.folder ? "folder" : "read";
  if (!artifact.done) return artifact.skipped ? "skipped" : "not yet";
  return artifact.folder ? "per capability" : "read";
}

function artifactPath(dir: string, artifact: StudioChange["artifacts"][number]) {
  if (artifact.path !== undefined) return artifact.path;
  if (artifact.id === "specs") return `${dir}/specs`;
  const output = artifact.outputPath?.replaceAll("\\", "/") ?? `${artifact.id}.md`;
  if (!/\.(md|markdown)$/i.test(output) || /^(?:\/|[a-z]:)|[\\*?[{}]|[!@+]\(/i.test(output))
    return null;
  const parts = output.split("/").filter((part) => part && part !== ".");
  if (!parts.length || parts.includes("..")) return null;
  return `${dir}/${parts.join("/")}`;
}

export function Artifacts({
  change,
  companion,
  changed,
  onRead,
}: {
  change: StudioChange;
  companion?: string;
  changed: ReadonlySet<string>;
  onRead: (path: string) => void;
}) {
  const dir = changeDir(change);
  const rows = change.artifacts.map((artifact) => {
    const path = artifactPath(dir, artifact);
    const parent =
      path && artifact.path === undefined ? path.slice(0, path.lastIndexOf("/")) : null;
    return { artifact, path, parent };
  });
  const parents = [...new Set(rows.flatMap(({ parent }) => (parent ? [parent] : [])))];
  const listings = useQueries({
    queries:
      companion === undefined ? [] : parents.map((parent) => vaultChildrenQuery(companion, parent)),
  });
  if (change.artifacts.length === 0)
    return <p className="m-0 text-sm text-muted">No artifacts yet.</p>;
  return (
    <ul className="m-0 -mx-2 grid list-none gap-0.5 p-0">
      {rows.map(({ artifact, path, parent }) => {
        const declared = artifact.path !== undefined;
        const folder =
          artifact.path === undefined ? artifact.id === "specs" : artifact.path.endsWith("/");
        const listing = parent ? listings[parents.indexOf(parent)]?.data : undefined;
        const done =
          listing !== undefined
            ? (listing?.entries ?? []).some(
                (entry) => entry.path === path && entry.kind === (folder ? "directory" : "file"),
              )
            : artifact.status === "done";
        const readable = path !== null && (done || declared) && companion !== undefined;
        const revised = path !== null && changed.has(path);
        return (
          <li key={artifact.id}>
            <button
              type="button"
              className={ITEM}
              disabled={!readable || folder}
              data-artifact={artifact.id}
              data-changed={revised ? "" : undefined}
              onClick={path === null ? undefined : () => onRead(path)}
            >
              {declared ? null : <Check done={done} />}
              <span className={done || declared ? "text-text" : "text-muted"}>{artifact.id}</span>
              {revised ? (
                CHANGED
              ) : (
                <span className="ml-auto text-xs text-muted">
                  {path === null && done
                    ? "done"
                    : artifactNote({
                        declared,
                        done,
                        folder,
                        skipped: artifact.status === "skipped",
                      })}
                </span>
              )}
              {readable && !folder ? <Icon name="right" className="text-muted" /> : null}
            </button>
            {readable && folder && !declared ? (
              <SpecFiles companion={companion} dir={dir} changed={changed} onRead={onRead} />
            ) : null}
          </li>
        );
      })}
    </ul>
  );
}

function useFollowedFile(companion: string, path: string) {
  const queryClient = useQueryClient();
  const file = useQuery(vaultQuery(companion, { path }));
  const [removed, setRemoved] = useState(false);
  useFileEvents(companion, path, (event) => {
    setRemoved(event.kind === "removed");
    if (event.kind !== "removed") void afterVaultFileChange(queryClient, companion);
  });
  return { open: file.data?.open ?? undefined, pending: file.isPending, removed };
}

function useReview(
  companion: string,
  path: string,
  open: { token: string; content: string } | undefined,
) {
  const reviewed = useReviewUi((state) => state.reviewed[reviewKey(companion, path)]);
  const markReviewed = useReviewUi((state) => state.markReviewed);
  const upToDate = reviewed !== undefined && open?.token === reviewed.token;
  const diff = useMemo(
    () => (reviewed && open ? (upToDate ? [] : lineDiff(reviewed.content, open.content)) : null),
    [reviewed, open, upToDate],
  );
  const count = (kind: "added" | "removed") =>
    diff?.filter((line) => line.kind === kind).length ?? 0;
  return {
    reviewed,
    diff,
    added: count("added"),
    dropped: count("removed"),
    upToDate,
    mark: () => open && markReviewed(companion, path, open),
  };
}

export function ArtifactReader({
  companion,
  path,
  change,
  view,
  onView,
  onBack,
}: {
  companion: string;
  path: string;
  change: StudioChange;
  view: ReaderView;
  onView: (view: ReaderView) => void;
  onBack: () => void;
}) {
  const { open, pending, removed } = useFollowedFile(companion, path);
  const { reviewed, diff, added, dropped, upToDate, mark } = useReview(companion, path, open);
  const name = changeFileName(change, path);
  return (
    <section className="grid content-start gap-3 px-5 py-4" aria-label={`Artifact ${name}`}>
      <div className="flex items-center gap-2">
        <Button size="sm" variant="ghost" className="-ml-2" onClick={onBack}>
          <Icon name="left" /> Artifacts
        </Button>
        <code className="min-w-0 truncate font-mono text-xs text-muted">{name}</code>
        <Link
          className="ml-auto inline-flex flex-none items-center gap-1.5 text-xs"
          to="/vault"
          search={(previous) => ({ ...previous, path })}
        >
          <Icon name="external" className="size-3.5" /> Open in Vault
        </Link>
      </div>
      <div className="flex flex-wrap items-center gap-1.5 border-b border-rule pb-2">
        <Button
          size="sm"
          variant={view === "current" ? "default" : "ghost"}
          aria-pressed={view === "current"}
          onClick={() => onView("current")}
        >
          Current
        </Button>
        <Button
          size="sm"
          variant={view === "changes" ? "default" : "ghost"}
          aria-pressed={view === "changes"}
          data-reader-view="changes"
          onClick={() => onView("changes")}
        >
          Changes
          {added + dropped > 0 ? (
            <span className="ml-1 font-mono text-2xs" data-change-count>
              <span className="text-accent">+{added}</span>{" "}
              <span className="text-bad">−{dropped}</span>
            </span>
          ) : null}
        </Button>
        <Button
          size="sm"
          variant={upToDate ? "ghost" : "primary"}
          className="ml-auto"
          disabled={!open || upToDate || removed}
          focusableWhenDisabled
          onClick={mark}
          data-mark-reviewed
        >
          <Icon name="check" /> {upToDate ? "Reviewed" : "Mark reviewed"}
        </Button>
      </div>
      <ReaderBody
        view={view}
        open={open}
        pending={pending}
        removed={removed}
        reviewed={reviewed}
        diff={diff}
      />
    </section>
  );
}
