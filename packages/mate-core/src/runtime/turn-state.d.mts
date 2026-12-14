import type { Stats } from "node:fs";

import type { Invocation } from "./skill-prefix";

export function turnStateDir(mateHome: string): string;
export function sessionFileName(session: string): string;
export function stepNoteFileName(session: string): string;
export function pruneStepNotes(
  dir: string,
  keep: string,
  now?: number,
  maxAgeMs?: number,
): Promise<void>;
export function replaceTurnFile(file: string, value: unknown): Promise<void>;
export function isPrivateDir(
  stat: Pick<Stats, "isDirectory" | "uid" | "mode">,
  uid?: number,
): boolean;
export function privateTurnDir(dir: string): Promise<string>;
export function appendTurnNote(file: string, note: object): Promise<void>;
export function readTurnNotes(file: string): Promise<Record<string, unknown>[]>;
export function noteStepStart(
  file: string,
  transcript: string,
  step: Invocation,
  at: string,
): Promise<void>;
export function readStepNote(
  file: string,
  step: Invocation,
  isStep?: (skill: string) => boolean,
): Promise<{ transcript: string; start?: string } | null>;
export function forgetStepStart(file: string, step: Invocation): Promise<void>;
export function turnSession(env: Record<string, string | undefined>): string | undefined;
export function mayStartStep(prompt: string): boolean;
export function mayReportStep(command: string): boolean;
