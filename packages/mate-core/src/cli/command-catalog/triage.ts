import { runtimesWith } from "../../runtime/agent-runtimes";
import type { CommandHelp } from "./types";

export const triageCommands: readonly CommandHelp[] = [
  {
    path: "triage",
    syntax: ["triage [<target>] [options]"],
    description: "Hand a mate problem to your agent.",
    args: [["<target>", "A fingerprint from mate friction list, or a report id"]],
    options: [
      [
        `--agent <${runtimesWith("triage").join("|")}>`,
        "The agent to start, when both are installed",
      ],
      ["--no-launch", "Prepare the session without starting an agent"],
    ],
  },
];
