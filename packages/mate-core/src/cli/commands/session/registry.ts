import { print } from "../../print";
import { usageHint } from "../../usage";
import { readOptions } from "../../options";
import {
  addSession,
  removeSession,
  SessionRegistryError,
  sessionRegistryPath,
} from "../../../runtime/session-registry";
import { listSessionsWithState, type SessionStateDeps } from "../../../lib/session-state";
import { stopSession, type SessionStopDeps } from "../../../lib/session-stop";
import { writeJsonStdout } from "../../write-json-stdout";

/**
 * `mate session add|list|remove|stop`: Machine Caller contract for editor plugins.
 * Always JSON on stdout; errors on stderr with a non-zero exit.
 */

function fail(message: string, usage = false): void {
  print.error(
    message,
    usage ? usageHint("session add", "session list", "session remove", "session stop") : undefined,
  );
  process.exitCode = 1;
}

export async function runSessionRegistryCommand(
  subcommand: "add" | "list" | "remove" | "stop",
  argv: string[],
  file: string = sessionRegistryPath(),
  stateDeps: SessionStateDeps = {},
  stopDeps: SessionStopDeps = {},
): Promise<void> {
  const options = readOptions(`session ${subcommand}`, argv);
  try {
    if (subcommand === "add") {
      const runtime = options.value("--runtime");
      const id = options.value("--id");
      const cwd = options.value("--cwd");
      const origin = options.value("--origin");
      if (!runtime || !id || !cwd) {
        return fail("session add needs --runtime, --id, and --cwd", true);
      }
      await writeJsonStdout(await addSession({ runtime, id, cwd, origin }, { file }));
      return;
    }
    if (subcommand === "list") {
      await writeJsonStdout(await listSessionsWithState({ file, ...stateDeps }));
      return;
    }
    if (options.args.length !== 1) {
      return fail(`session ${subcommand} needs one session id`, true);
    }
    const id = options.args[0]!;
    if (subcommand === "stop") {
      await writeJsonStdout(await stopSession(id, { file, ...stopDeps }));
      return;
    }
    await writeJsonStdout(await removeSession(id, file));
  } catch (error) {
    if (error instanceof SessionRegistryError) return fail(error.message);
    throw error;
  }
}
