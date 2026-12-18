import { assembleCompanionPayload, type StudioCompanionResponse } from "./payload";

export interface StudioSnapshot {
  response: StudioCompanionResponse;
  collectedAt: number;
}

export interface StudioSnapshotCache {
  read(companionPath: string, refresh: boolean): Promise<StudioSnapshot>;
}

export interface StudioSnapshotCacheDeps {
  assembleCompanionPayload?: (companionPath: string) => Promise<StudioCompanionResponse>;
  now?: () => number;
}

/**
 * Holds each companion's collected state for the cache's life; only a `refresh` read collects
 * again. Concurrent reads of one companion share a single collection.
 */
export function createStudioSnapshotCache(deps: StudioSnapshotCacheDeps = {}): StudioSnapshotCache {
  const assemble = deps.assembleCompanionPayload ?? assembleCompanionPayload;
  const now = deps.now ?? Date.now;
  const snapshots = new Map<string, StudioSnapshot>();
  const inFlight = new Map<string, Promise<StudioSnapshot>>();

  const collect = (companionPath: string): Promise<StudioSnapshot> => {
    const startedAt = now();
    const pending = assemble(companionPath).then((response) => {
      const snapshot: StudioSnapshot = { response, collectedAt: startedAt };
      const held = snapshots.get(companionPath);
      if (!held || held.collectedAt <= startedAt) snapshots.set(companionPath, snapshot);
      return snapshot;
    });

    inFlight.set(companionPath, pending);
    return pending.finally(() => {
      if (inFlight.get(companionPath) === pending) inFlight.delete(companionPath);
    });
  };

  return {
    read(companionPath: string, refresh: boolean): Promise<StudioSnapshot> {
      if (!refresh) {
        const cached = snapshots.get(companionPath);
        if (cached) return Promise.resolve(cached);
        const pending = inFlight.get(companionPath);
        if (pending) return pending;
      }
      return collect(companionPath);
    },
  };
}
