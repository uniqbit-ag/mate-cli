import { realPath } from "@uniqbit/mate-core/mcp-host";
import { releaseSnapshot, type ForgeCloneResult } from "./forge-clone";

/** What a forge source serves at one moment. */
export interface ForgeReading {
  /** Real path of the bare clone, or of the companion's snapshot folder. */
  root: string;
  /** The commit served. */
  commit: string;
  /** Why the latest sync failed while the commit fetched before it is served. */
  stale?: string;
  /** Why nothing is served: the forge refused the latest fetch. */
  withheld?: string;
}

/**
 * One source served from a forge clone, from its first sync to the removal of
 * its last snapshot. Every tool call reads {@link current} once; a refresh
 * swaps the reading, and a snapshot it replaces stays until
 * {@link RETIRE_AFTER_MS} later, unless a source serves it again.
 */
export interface ForgeSource {
  /** `companions[0] (acme)` or `working[1] (acme/web)`, for messages. */
  readonly label: string;
  /** Minutes between refreshes; 0 for none. */
  readonly refreshMinutes: number;
  current(): ForgeReading;
  /** Fetches again; returns the line to log, if any. */
  refresh(): Promise<string | undefined>;
}

/**
 * Syncs the clone, waiting at most `lockTimeoutMs` for another server holding
 * it; a non-bare `ok` result holds its snapshot once.
 */
export type ForgeSyncFn = (lockTimeoutMs?: number) => Promise<ForgeCloneResult>;

export interface OpenForgeSourceOptions {
  label: string;
  refreshMinutes: number;
  sync: ForgeSyncFn;
  /** Runs a replaced snapshot's release later; after {@link RETIRE_AFTER_MS} by default. */
  defer?: (release: () => Promise<void>) => void;
}

/** How long a replaced snapshot stays, so tool calls still reading it finish. */
export const RETIRE_AFTER_MS = 5 * 60 * 1000;

/** A refresh does not wait long for another server syncing the same clone; the next one tries again. */
const REFRESH_LOCK_TIMEOUT_MS = 5000;

const short = (commit: string) => commit.slice(0, 12);

function afterRetireDelay(release: () => Promise<void>): void {
  setTimeout(() => void release(), RETIRE_AFTER_MS).unref();
}

/** A snapshot left behind is removed by a later start, so a failure to remove it is not one of the refresh. */
function releaseQuietly(root: string): Promise<void> {
  return releaseSnapshot(root).catch(() => {});
}

/** Syncs a source for the first time; a failure stops the start. */
export async function openForgeSource(
  options: OpenForgeSourceOptions,
): Promise<{ ok: true; source: ForgeSource } | { ok: false; error: string }> {
  const first = await options.sync();
  if (!first.ok) return { ok: false, error: first.error };
  return { ok: true, source: new ServedForgeSource(options, first) };
}

class ServedForgeSource implements ForgeSource {
  readonly label: string;
  readonly refreshMinutes: number;
  private reading: ForgeReading;
  private readonly sync: ForgeSyncFn;
  private readonly defer: (release: () => Promise<void>) => void;

  constructor(options: OpenForgeSourceOptions, first: Extract<ForgeCloneResult, { ok: true }>) {
    this.label = options.label;
    this.refreshMinutes = options.refreshMinutes;
    this.sync = options.sync;
    this.defer = options.defer ?? afterRetireDelay;
    this.reading = {
      root: realPath(first.root),
      commit: first.commit,
      ...(first.stale ? { stale: first.stale } : {}),
    };
  }

  current(): ForgeReading {
    return this.reading;
  }

  async refresh(): Promise<string | undefined> {
    let result: ForgeCloneResult;
    try {
      result = await this.sync(REFRESH_LOCK_TIMEOUT_MS);
    } catch (error) {
      result = {
        ok: false,
        error: error instanceof Error ? error.message : String(error),
        local: true,
      };
    }
    return result.ok ? this.served(result) : this.failed(result);
  }

  /**
   * An unreachable forge or a failure on this machine keeps the commit served,
   * logged once until a sync works again; a clone another server holds skips
   * the refresh. Any other failure withholds the source.
   */
  private failed(result: Extract<ForgeCloneResult, { ok: false }>): string | undefined {
    const { label, reading } = this;
    if (result.busy) return undefined;
    if (result.unreachable || result.local) {
      if (reading.withheld || reading.stale) return undefined;
      this.reading = { ...reading, stale: result.error };
      return `${label}: still serving ${short(reading.commit)}: ${result.error}`;
    }
    if (reading.withheld === result.error) return undefined;
    this.reading = { ...reading, withheld: result.error };
    return `${label}: withheld until a fetch works again: ${result.error}`;
  }

  private async served(
    result: Extract<ForgeCloneResult, { ok: true }>,
  ): Promise<string | undefined> {
    const { label, reading } = this;
    const root = realPath(result.root);
    // The forge did not answer, so nothing has confirmed access again.
    if (result.stale && reading.withheld) {
      await releaseQuietly(root);
      return undefined;
    }
    const lines: string[] = [];
    if (reading.withheld) lines.push(`${label}: served again`);
    if (result.commit !== reading.commit)
      lines.push(`${label}: now serving ${short(result.commit)}`);
    if (result.stale) {
      if (!reading.stale)
        lines.push(`${label}: still serving ${short(result.commit)}: ${result.stale}`);
    } else if (reading.stale && lines.length === 0) {
      lines.push(`${label}: fetching works again`);
    }
    this.reading = {
      root,
      commit: result.commit,
      ...(result.stale ? { stale: result.stale } : {}),
    };
    if (root === reading.root) await releaseQuietly(root);
    else this.defer(() => releaseQuietly(reading.root));
    return lines.length > 0 ? lines.join("; ") : undefined;
  }
}

/**
 * Refreshes every source every `refreshMinutes`; a source with 0 is fetched
 * only at start. A refresh still running when the next is due is not doubled.
 * The timers never keep the process alive. Returns the function that stops
 * them.
 */
export function startForgeRefresh(
  sources: readonly ForgeSource[],
  log: (line: string) => void,
): () => void {
  const timers = sources
    .filter((source) => source.refreshMinutes > 0)
    .map((source) => {
      let running = false;
      const timer = setInterval(() => {
        if (running) return;
        running = true;
        void source
          .refresh()
          .then((line) => {
            if (line) log(line);
          })
          .catch((error: unknown) => {
            log(
              `${source.label}: refresh failed: ${error instanceof Error ? error.message : String(error)}`,
            );
          })
          .finally(() => {
            running = false;
          });
      }, source.refreshMinutes * 60_000);
      timer.unref();
      return timer;
    });
  return () => {
    for (const timer of timers) clearInterval(timer);
  };
}
