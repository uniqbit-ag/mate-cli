import { guardLaunchEnvironment } from "../runtime/launch-env-guard";

export type HookEnv = Record<string, string | undefined>;

export interface HookCall {
  env: HookEnv;
  cwd: string;
  argv: readonly string[];
  input: unknown;
}

/**
 * The folder a hook resolves its session for: the
 * input's `cwd`, which follows the session into a worktree after EnterWorktree,
 * then `CLAUDE_PROJECT_DIR`, which still names the folder the session started
 * in, then the process's own folder.
 */
export function hookFolder(input: unknown, env: HookEnv, cwd: string): string {
  const fromInput =
    input && typeof input === "object" ? (input as { cwd?: unknown }).cwd : undefined;
  return (typeof fromInput === "string" && fromInput) || env.CLAUDE_PROJECT_DIR || cwd;
}

export interface HookOutcome {
  exitCode: number;
  stdout: string;
}

export function hookOutcome(output: object | null): HookOutcome {
  return { exitCode: 0, stdout: output ? `${JSON.stringify(output)}\n` : "" };
}

async function readStdin(): Promise<string> {
  if (process.stdin.isTTY) return "";
  const chunks: Buffer[] = [];
  for await (const chunk of process.stdin) chunks.push(Buffer.from(chunk));
  return Buffer.concat(chunks).toString("utf8");
}

async function readHookInput(): Promise<unknown> {
  const raw = await readStdin();
  try {
    return JSON.parse(raw) as unknown;
  } catch {
    return null;
  }
}

/**
 * A hook shim's whole run: read the payload, build the outcome, write it.
 * `onError` turns a failure in either step into an outcome, so the shim still exits zero.
 */
export async function runHook(
  build: (input: unknown) => HookOutcome | Promise<HookOutcome>,
  onError: (error: unknown) => HookOutcome,
  readInput: () => Promise<unknown> = readHookInput,
): Promise<number> {
  let outcome: HookOutcome;
  try {
    // A background session can inherit another launch's environment from Claude's daemon.
    guardLaunchEnvironment(process.env, process.cwd());
    outcome = await build(await readInput());
  } catch (error) {
    outcome = onError(error);
  }
  writeHookStdout(outcome.stdout);
  return outcome.exitCode;
}

/** Swallows stdout errors: a parent that stopped reading would otherwise end the write in an uncaught `EPIPE`. */
function writeHookStdout(stdout: string): void {
  if (!stdout) return;
  process.stdout.on("error", () => {});
  process.stdout.write(stdout);
}
