import type { CommandHelp } from "./types";

export const reportCommands: readonly CommandHelp[] = [
  {
    path: "report",
    summary: "Create an HTML report from a report file",
    readsOwnOptions: true,
    syntax: ["report --input <file|-> [--json]"],
    description: "Turn a report file into an HTML report and print where it is, as JSON.",
    options: [
      ["--input <file|->", "The report file, or - for stdin"],
      ["--json", "Check the report only, without HTML"],
    ],
  },
];
