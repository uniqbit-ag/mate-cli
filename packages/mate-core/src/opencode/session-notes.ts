import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";

import { repoLocalDirPath } from "../runtime/repo-local";
import { writeAtomic } from "../runtime/write-atomic";

/** The OpenCode V2 server API has no toast, so the TUI reads these notes and toasts new ones. */
export type SessionNotePhase = "prepare" | "sync";

type SessionNotes = Partial<Record<SessionNotePhase, string[]>>;

function notesPath(repoPath: string): string {
  return path.join(repoLocalDirPath(repoPath), "session-notes.json");
}

function readAll(repoPath: string): SessionNotes {
  try {
    const parsed = JSON.parse(fs.readFileSync(notesPath(repoPath), "utf8")) as unknown;
    return typeof parsed === "object" && parsed !== null ? (parsed as SessionNotes) : {};
  } catch {
    return {};
  }
}

const inFlight = new Map<string, Promise<void>>();

/** Replaces one phase's notes; an empty list clears them. Best-effort. */
export function recordSessionNotes(
  repoPath: string,
  phase: SessionNotePhase,
  notes: readonly string[],
): Promise<void> {
  const target = notesPath(repoPath);
  const recorded = (inFlight.get(target) ?? Promise.resolve()).then(() =>
    writeNotes(repoPath, target, phase, notes),
  );
  inFlight.set(target, recorded);
  void recorded.then(() => {
    if (inFlight.get(target) === recorded) inFlight.delete(target);
  });
  return recorded;
}

async function writeNotes(
  repoPath: string,
  target: string,
  phase: SessionNotePhase,
  notes: readonly string[],
): Promise<void> {
  const next: SessionNotes = { ...readAll(repoPath), [phase]: [...notes] };
  try {
    if (Object.values(next).every((lines) => !lines?.length)) {
      await fsp.rm(target, { force: true });
      return;
    }
    await fsp.mkdir(path.dirname(target), { recursive: true });
    await writeAtomic(target, `${JSON.stringify(next, null, 2)}\n`);
  } catch {}
}

export function readSessionNotes(repoPath: string): string[] {
  return Object.values(readAll(repoPath)).flatMap((lines) =>
    Array.isArray(lines) ? lines.filter((line) => typeof line === "string") : [],
  );
}
