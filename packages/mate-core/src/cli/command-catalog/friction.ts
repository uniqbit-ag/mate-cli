import { commandGroup, JSON_OPTION } from "./shared";
import type { CommandHelp } from "./types";

export const frictionCommands: readonly CommandHelp[] = [
  commandGroup("friction", "Record and list problems with mate."),
  {
    path: "friction on",
    summary: "Start recording on this machine",
    syntax: ["friction on"],
    description: "Start recording on this machine. It is off by default.",
  },
  {
    path: "friction off",
    summary: "Stop recording; the records stay",
    syntax: ["friction off"],
    description: "Stop recording. The records stay.",
  },
  {
    path: "friction status",
    summary: "Show whether recording is on",
    syntax: ["friction status [options]"],
    description: "Show whether recording is on and where the records are.",
    options: [JSON_OPTION],
  },
  {
    path: "friction list",
    readsOwnOptions: true,
    syntax: ["friction list [options]"],
    description: "List recorded problems.",
    options: [
      ["--days <n>", "Number of days, up to 90; default: 30"],
      ["--all", "Include every companion on this machine"],
      ["--state <open|handled|all>", "Which problems to list; default: open"],
      JSON_OPTION,
    ],
  },
  {
    path: "friction report",
    readsOwnOptions: true,
    summary: "Report a problem",
    syntax: ["friction report [<event-id>] --kind <kind> --expected <text> [options]"],
    description: "Report a problem with mate.",
    args: [["<event-id>", "The recorded problem; leave it out for a free report"]],
    options: [
      ["--kind <bug|unclear|missing>", "What went wrong; required"],
      ["--expected <text>", "What you expected; required", "free-text"],
      ["--subject <type>[:<name>]", "What it is about; required for a free report"],
      ["--evidence <text>", "What you saw; required for a free report", "free-text"],
      ["--cost <blocker|detour|papercut>", "How much it cost you"],
      ["--workaround <text>", "What you did instead", "free-text"],
      JSON_OPTION,
    ],
    notes: ["Subject types: command, hook, skill, guidance, capability, docs."],
  },
  {
    path: "friction mark",
    readsOwnOptions: true,
    syntax: ["friction mark <target> --state <state> [options]"],
    description: "Mark a problem as handled.",
    args: [["<target>", "A fingerprint from mate friction list, or a report id"]],
    options: [
      ["--state <state>", "open, fixed, reported or dismissed; required"],
      ["--note <text>", "Why", "free-text"],
      ["--link <url>", "The issue; needs --state reported"],
      JSON_OPTION,
    ],
  },
];
