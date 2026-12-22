import type { CommandHelp } from "./types";

export const reportCommands: readonly CommandHelp[] = [
  {
    path: "report",
    summary: "Show token usage and cost",
    readsOwnOptions: true,
    syntax: ["report [options]"],
    description: "Show token usage and cost of the companion and its repositories, as JSON.",
    options: [
      ["--days <n>", "Number of days, 1 to 365; default: 7"],
      ["--input <file|->", "Turn this report file, or stdin, into an HTML report"],
      ["--json", "With --input: check the report only, without HTML"],
    ],
    notes: ["--days and --input cannot be combined."],
  },
];
