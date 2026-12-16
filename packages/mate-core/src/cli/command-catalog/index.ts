import { artifactCommands } from "./artifact";
import { capCommands } from "./cap";
import { companionCommands } from "./companion";
import { configCommands } from "./config";
import { doctorCommands } from "./doctor";
import { frictionCommands } from "./friction";
import { hubCommands } from "./hub";
import { installCommands } from "./install";
import { launchCommands } from "./launch";
import { pluginCommands } from "./plugin";
import { reportCommands } from "./report";
import { sessionCommands } from "./session";
import { studioCommands } from "./studio";
import { triageCommands } from "./triage";
import { unwrapCommands } from "./unwrap";
import { updateCommands } from "./update";
import { vscodeCommands } from "./vscode";
import { workflowCommands } from "./workflow";
import { workingCommands } from "./working";
import { wrapCommands } from "./wrap";
import type { CommandHelp } from "./types";

export { OVERVIEW } from "./overview";
export type { CommandHelp, HelpRow } from "./types";

/** Every command and subcommand, in the order of `mate help all`. */
export const COMMAND_CATALOG: readonly CommandHelp[] = [
  ...installCommands,
  ...companionCommands,
  ...workingCommands,
  ...wrapCommands,
  ...unwrapCommands,
  ...artifactCommands,
  ...workflowCommands,
  ...doctorCommands,
  ...studioCommands,
  ...reportCommands,
  ...frictionCommands,
  ...triageCommands,
  ...updateCommands,
  ...configCommands,
  ...pluginCommands,
  ...vscodeCommands,
  ...hubCommands,
  ...sessionCommands,
  ...capCommands,
  ...launchCommands,
];
