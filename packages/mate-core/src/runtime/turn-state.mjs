// The turn hook's state folder and fast prefilters, shared by the Claude plugin's
// workflow-turn shim, src/hooks/workflow-turn.ts, the OpenCode turn hook and
// `mate workflow done`. Plain JavaScript with node: imports only, so the shim reads it
// without loading ts-loader.
import { randomUUID } from "node:crypto";
import { constants as fsConstants } from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";

/** The turn state folder in Mate's home folder `mateHome`. */
export function turnStateDir(mateHome) {
  return path.join(mateHome, "turn-hooks");
}

const safeSession = (session) => session.replace(/[^A-Za-z0-9_-]/g, "_");

/** The state file name of `session`, any character outside `[A-Za-z0-9_-]` replaced. */
export function sessionFileName(session) {
  return `${safeSession(session)}.json`;
}

const STEP_NOTE_SUFFIX = ".steps.json";

export function stepNoteFileName(session) {
  return `${safeSession(session)}${STEP_NOTE_SUFFIX}`;
}

const STEP_NOTE_MAX_AGE_MS = 30 * 24 * 60 * 60 * 1000;

async function pruneStepNotes(dir, keep) {
  const now = Date.now();
  const names = await fs.readdir(dir).catch(() => []);
  await Promise.all(
    names
      .filter((name) => name.endsWith(STEP_NOTE_SUFFIX) && name !== keep)
      .map(async (name) => {
        const file = path.join(dir, name);
        const stat = await fs.lstat(file).catch(() => null);
        if (stat?.isFile() && now - stat.mtimeMs > STEP_NOTE_MAX_AGE_MS) {
          await fs.rm(file, { force: true }).catch(() => {});
        }
      }),
  );
}

/** Written beside `file` and renamed over it, which replaces a planted link, never follows it. */
export async function replaceTurnFile(file, value) {
  const temporary = `${file}.${randomUUID()}.tmp`;
  await fs.writeFile(temporary, `${JSON.stringify(value)}\n`, { flag: "wx", mode: 0o600 });
  await fs.rename(temporary, file);
}

/**
 * Whether an `lstat` of the state folder shows a directory owned by `uid` that no one else can
 * enter; a link is no directory. Without a `uid` (Windows), only the directory is checked.
 */
export function isPrivateDir(stat, uid) {
  if (!stat.isDirectory()) return false;
  return uid === undefined || (stat.uid === uid && (stat.mode & 0o077) === 0);
}

/** Creates `dir` private when missing; throws unless it is a private directory. */
export async function privateTurnDir(dir) {
  await fs.mkdir(dir, { recursive: true, mode: 0o700 });
  if (!isPrivateDir(await fs.lstat(dir), process.getuid?.())) {
    throw new Error(`${dir} is not a private directory`);
  }
  return dir;
}

/**
 * Appends `note` to the state file `file` as one JSON line in a single write, so parallel tool
 * calls each keep theirs; only in a private folder, never through a planted link.
 */
export async function appendTurnNote(file, note) {
  await privateTurnDir(path.dirname(file));
  const { O_APPEND, O_CREAT, O_NOFOLLOW, O_WRONLY } = fsConstants;
  const handle = await fs.open(file, O_WRONLY | O_APPEND | O_CREAT | (O_NOFOLLOW ?? 0), 0o600);
  try {
    await handle.write(`${JSON.stringify(note)}\n`);
  } finally {
    await handle.close();
  }
}

/**
 * The JSON notes of the state file `file`, one per line; none unless its folder is private and
 * the file is no link.
 */
export async function readTurnNotes(file) {
  let content = "";
  try {
    if (!isPrivateDir(await fs.lstat(path.dirname(file)), process.getuid?.())) return [];
    const { O_NOFOLLOW, O_RDONLY } = fsConstants;
    const handle = await fs.open(file, O_RDONLY | (O_NOFOLLOW ?? 0));
    try {
      content = await handle.readFile("utf8");
    } finally {
      await handle.close();
    }
  } catch {
    return [];
  }
  return content.split("\n").flatMap((line) => {
    try {
      const note = JSON.parse(line);
      return note && typeof note === "object" ? [note] : [];
    } catch {
      return [];
    }
  });
}

const stepKey = ({ skill, change }) => `${skill} ${change}`;

async function replayStepNotes(file, isStep = () => true) {
  let transcript = null;
  const starts = {};
  for (const note of await readTurnNotes(file)) {
    const { started, at, reported } = note;
    if (typeof started === "string" && typeof at === "string" && isStep(started.split(" ")[0])) {
      if (typeof note.transcript === "string") transcript = note.transcript;
      starts[started] ??= at;
    }
    if (typeof reported === "string") delete starts[reported];
  }
  return transcript === null ? null : { transcript, starts };
}

/**
 * Notes in the step note `file` where a session's models are read: its transcript and, unless
 * an earlier start of `step` is noted, that `step` started at `at` (ISO 8601). Unlike turn
 * state the note outlasts the turn. It holds no text of the conversation. Also removes other
 * sessions' step notes beside `file` left unchanged for 30 days.
 */
export async function noteStepStart(file, transcript, step, at) {
  await appendTurnNote(file, { transcript, started: stepKey(step), at });
  await pruneStepNotes(path.dirname(file), path.basename(file));
}

/** Null unless a start of a skill `isStep` accepts is noted. */
export async function readStepNote(file, step, isStep) {
  const note = await replayStepNotes(file, isStep);
  if (!note) return null;
  const start = note.starts[stepKey(step)];
  return { transcript: note.transcript, ...(start ? { start } : {}) };
}

export async function forgetStepStart(file, step) {
  const note = await replayStepNotes(file);
  if (!note || !(stepKey(step) in note.starts)) return;
  await appendTurnNote(file, { reported: stepKey(step) });
}

/** The agent session a command runs in, from the runtime's environment; undefined outside one. */
export function turnSession(env) {
  return (
    env.CLAUDE_CODE_SESSION_ID ||
    env.OPENCODE_SESSION_ID ||
    env.PI_SESSION_ID ||
    env.ANTIGRAVITY_TRAJECTORY_ID ||
    undefined
  );
}

/** Whether `prompt` may start a step: it opens with any runtime's skill prefix. */
export function mayStartStep(prompt) {
  return /^\s*[/@$]/.test(prompt);
}

/** Whether `command` may report a step: it holds `workflow done`. */
export function mayReportStep(command) {
  return /\bworkflow\s+done\b/.test(command);
}
