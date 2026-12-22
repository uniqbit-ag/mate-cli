import { print } from "../../print";
import { OptionError, readOptions } from "../../options";
import { GlobalConfigStore } from "../../../lib/orchestrator/global-config-store";
import { querySessionContext } from "../../../lib/orchestrator/session-context-link";
import { absoluteAsWritten, canonicalPath } from "../../../runtime/physical-path";
import {
  SESSION_CONTEXT_PROTOCOL,
  sessionContextReply,
  type SessionContextResult,
} from "../../../runtime/session-context";
import { writeJsonStdout } from "../../write-json-stdout";
import { errorMessage } from "../../../runtime/error-message";

export interface SessionContextArgs {
  repo: string;
  json: boolean;
}

export function parseSessionContextArgs(
  argv: string[],
  cwd: string = process.cwd(),
): SessionContextArgs {
  const options = readOptions("session context", argv);
  const repo = options.value("--repo");
  return {
    /** `link/..` resolves beside the link's target, as the OS does. */
    repo: repo === undefined ? cwd : canonicalPath(absoluteAsWritten(repo, cwd)),
    json: options.has("--json"),
  };
}

export const sessionContextCommandDeps = {
  configStore: (): GlobalConfigStore => new GlobalConfigStore(),
};

function writeJsonError(code: "usage" | "internal", message: string): Promise<void> {
  return writeJsonStdout(
    { protocol: SESSION_CONTEXT_PROTOCOL, error: { code, message } },
    { space: 0 },
  );
}

function printHuman(result: SessionContextResult): void {
  if (!result.ok) {
    print.error(`${result.error.message} (${result.error.code})`);
    return;
  }
  const { context } = result;
  print.info(`companion: ${context.companionPath}`);
  print.info(`repository: ${context.repositoryId} (${context.repositoryPath})`);
}

/**
 * `mate session context`: the companion and policy Mate resolves for a folder,
 * for a Claude plugin in a plain session. Under `--json`, stdout holds exactly
 * one JSON object, on success and on failure.
 */
export async function runSessionContextCommand(
  argv: string[],
  cwd: string = process.cwd(),
): Promise<SessionContextResult | null> {
  let parsed: SessionContextArgs;
  try {
    parsed = parseSessionContextArgs(argv, cwd);
  } catch (error) {
    if (!(error instanceof OptionError)) throw error;
    if (argv.includes("--json")) await writeJsonError("usage", error.message);
    print.error(error.message, error.hint);
    process.exitCode = 1;
    return null;
  }

  let result: SessionContextResult;
  try {
    result = await querySessionContext(parsed.repo, {
      configStore: sessionContextCommandDeps.configStore(),
    });
  } catch (error) {
    const message = errorMessage(error);
    if (parsed.json) await writeJsonError("internal", message);
    print.error(`session context failed: ${message}`);
    process.exitCode = 1;
    return null;
  }
  if (parsed.json) {
    await writeJsonStdout(sessionContextReply(result), { space: 0 });
    if (!result.ok) print.error(result.error.message);
  } else {
    printHuman(result);
  }
  if (!result.ok) process.exitCode = 1;
  return result;
}
