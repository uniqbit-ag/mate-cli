import type { ForgeCloneResult } from "./forge-clone";
import type { ForgeSync } from "./sources";

const short = (commit: string) => commit.slice(0, 12);

/**
 * Fetches one forge source again and updates its state in place, so every
 * session sees the new commit on its next call. Returns the line to log, or
 * null when nothing changed.
 */
export async function refreshForgeSource(sync: ForgeSync): Promise<string | null> {
  const { state, label } = sync;
  let result: ForgeCloneResult;
  try {
    result = await sync.fetch();
  } catch (error) {
    result = { ok: false, error: error instanceof Error ? error.message : String(error) };
  }

  if (!result.ok) {
    if (result.rejected) {
      if (state.withheld === result.error) return null;
      state.withheld = result.error;
      return `${label}: withheld until the forge accepts the token again: ${result.error}`;
    }
    if (state.stale === result.error) return null;
    state.stale = result.error;
    return `${label}: still serving ${short(state.commit)}: ${result.error}`;
  }

  // The forge did not answer, so it has not accepted the token yet.
  if (result.stale && state.withheld) return null;
  const lines: string[] = [];
  if (state.withheld) lines.push(`${label}: served again`);
  delete state.withheld;
  if (result.commit !== state.commit) {
    lines.push(`${label}: now serving ${short(result.commit)}`);
    state.commit = result.commit;
  }
  if (result.stale) {
    if (state.stale !== result.stale) {
      lines.push(`${label}: still serving ${short(state.commit)}: ${result.stale}`);
    }
    state.stale = result.stale;
  } else if (state.stale) {
    delete state.stale;
    if (lines.length === 0) lines.push(`${label}: fetching works again`);
  }
  return lines.length > 0 ? lines.join("; ") : null;
}

/**
 * Fetches every forge source again every `refreshMinutes` of its forge; a
 * source with 0 is fetched only at start. A refresh still running when the
 * next is due is not doubled. The timers never keep the process alive.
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
          .then((line) => {
            if (line) log(line);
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
