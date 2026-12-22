import type { WorksetSessionCloseReason } from "../../../tools/setup/service";

export type SessionCloseReason = WorksetSessionCloseReason;

/** Ends a companion's sessions for a Workset; resolves once they are reaped. */
export type SessionCloser = (
  companionPath: string,
  worksetId: string,
  reason: SessionCloseReason,
) => Promise<void>;

export class LiveSessions {
  private readonly open = new Map<string, number>();
  private readonly listeners = new Set<(worksetId: string) => void>();
  private closer: SessionCloser | null = null;

  /** The terminal's way to end sessions; without one, `close` ends nothing. */
  closeWith(closer: SessionCloser): void {
    this.closer = closer;
  }

  close(companionPath: string, worksetId: string, reason: SessionCloseReason): Promise<void> {
    return this.closer?.(companionPath, worksetId, reason) ?? Promise.resolve();
  }

  /** A session for the Workset started; pickup leaves the Workset alone until it ends. */
  begin(worksetId: string): void {
    this.open.set(worksetId, (this.open.get(worksetId) ?? 0) + 1);
  }

  /**
   * The session left the terminal: the Workset is free at once, and listeners hear of it
   * once `reaped` settles, when its container may be free for a waiting run.
   */
  end(worksetId: string, reaped: Promise<unknown> = Promise.resolve()): void {
    const count = this.open.get(worksetId) ?? 0;
    if (count <= 1) this.open.delete(worksetId);
    else this.open.set(worksetId, count - 1);
    const announce = () => {
      for (const listener of this.listeners) listener(worksetId);
    };
    void reaped.then(announce, announce);
  }

  busy(): ReadonlySet<string> {
    return new Set(this.open.keys());
  }

  onEnded(listener: (worksetId: string) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }
}
