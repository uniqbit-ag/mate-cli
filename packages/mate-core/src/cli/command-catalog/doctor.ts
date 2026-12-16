import { JSON_OPTION } from "./shared";
import type { CommandHelp } from "./types";

export const doctorCommands: readonly CommandHelp[] = [
  {
    path: "doctor",
    syntax: ["doctor [options]"],
    description: "Check this setup.",
    options: [JSON_OPTION, ["--frozen-plugins", "Check without this machine's local plugins"]],
    details: {
      title: "States",
      rows: [
        ["working", "This folder is in a linked repository"],
        ["companion", "This folder is a companion"],
        ["hub", "This folder is a companion hub"],
        ["core", "This folder is linked to no companion"],
      ],
    },
  },
];
