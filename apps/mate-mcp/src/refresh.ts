import { realPath } from "@uniqbit/mate-core/mcp-host";
import { markRetiring, retireIfMarked, type ForgeCloneResult } from "./forge-clone";
import type { ForgeSync } from "./sources";

const short = (commit: string) => commit.slice(0, 12);

/** How long a replaced snapshot stays, so tool calls still reading it finish. */
export const RETIRE_AFTER_MS = 5 * 60 * 1000;

export interface RefreshOutcome {
  /** The line to log; absent when nothing changed. */
  line?: string;
  /** The snapshot folder no longer served, to remove once running calls are done. */
  retired?: string;
  /** The mark of this retirement; only the latest mark of a folder removes it. */
  mark?: number;
}

/**
 * Fetches one forge source again and updates its state and root in place, so
 * every session sees the new commit on its next call. An unreachable forge or
 * a failure on this machine keeps the commit served, logged once until a sync
 * works again; a clone another server holds skips the refresh. Any other
 * failure, such as a rejected token or a repository the token can no longer
 * see, withholds the source.
 */
export async function refreshForgeSource(sync: ForgeSync): Promise<RefreshOutcome> {
  const outcome = await refreshOnce(sync);
  return outcome.retired ? { ...outcome, mark: markRetiring(outcome.retired) } : outcome;
}

async function refreshOnce(sync: ForgeSync): Promise<RefreshOutcome> {
  const { state, label } = sync;
  let result: ForgeCloneResult;
  try {
    result = await sync.fetch();
  } catch (error) {
    result = {
      ok: false,
      error: error instanceof Error ? error.message : String(error),
      local: true,
    };
  }

  if (!result.ok) {
    if (result.busy) return {};
    if (result.unreachable || result.local) {
      if (state.withheld || state.stale) return {};
      state.stale = result.error;
      return { line: `${label}: still serving ${short(state.commit)}: ${result.error}` };
    }
    if (state.withheld === result.error) return {};
    state.withheld = result.error;
    return { line: `${label}: withheld until a fetch works again: ${result.error}` };
  }

  // The forge did not answer, so nothing has confirmed access again.
  if (result.stale && state.withheld) {
    const unserved = realPath(result.root);
    return unserved === sync.source.root ? {} : { retired: unserved };
  }
  const lines: string[] = [];
  if (state.withheld) lines.push(`${label}: served again`);
  delete state.withheld;
  let retired: string | undefined;
  const root = realPath(result.root);
  if (root !== sync.source.root) {
    retired = sync.source.root;
    sync.source.root = root;
  }
  if (result.commit !== state.commit) {
    lines.push(`${label}: now serving ${short(result.commit)}`);
    state.commit = result.commit;
  }
  if (result.stale) {
    if (!state.stale) {
      lines.push(`${label}: still serving ${short(state.commit)}: ${result.stale}`);
    }
    state.stale = result.stale;
  } else if (state.stale) {
    delete state.stale;
    if (lines.length === 0) lines.push(`${label}: fetching works again`);
  }
  return {
    ...(lines.length > 0 ? { line: lines.join("; ") } : {}),
    ...(retired ? { retired } : {}),
  };
}

/**
 * Removes a replaced snapshot, unless a sync, this one or another of the same
 * clone, serves it, a sync has served it again since it was replaced, or it
 * was replaced again after `mark`.
 */
export async function retireUnlessServed(
  syncs: readonly ForgeSync[],
  retired: string,
  mark?: number,
): Promise<void> {
  await retireIfMarked(
    retired,
    syncs.some((sync) => sync.source.root === retired),
    mark,
  );
}

/**
 * Fetches every forge source again every `refreshMinutes` of its forge; a
 * source with 0 is fetched only at start. A refresh still running when the
 * next is due is not doubled. A replaced snapshot is removed
 * {@link RETIRE_AFTER_MS} later. The timers never keep the process alive.
 * Returns the function that stops them.
 */
export function startForgeRefresh(
  syncs: readonly ForgeSync[],
  log: (line: string) => void,
): () => void {
  const timers = syncs
    .filter((sync) => sync.refreshMinutes > 0)
    .map((sync) => {
      let running = false;
      const timer = setInterval(() => {
        if (running) return;
        running = true;
        void refreshForgeSource(sync)
          .then(({ line, retired, mark }) => {
            if (line) log(line);
            if (retired) {
              setTimeout(
                () => void retireUnlessServed(syncs, retired, mark).catch(() => {}),
                RETIRE_AFTER_MS,
              ).unref();
            }
          })
          .finally(() => {
            running = false;
          });
      }, sync.refreshMinutes * 60_000);
      timer.unref();
      return timer;
    });
  return () => {
    for (const timer of timers) clearInterval(timer);
  };
}
