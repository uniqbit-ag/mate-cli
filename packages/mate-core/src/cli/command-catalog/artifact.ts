import { commandGroup, COMPANION_OPTION, JSON_OPTION } from "./shared";
import type { CommandHelp, OptionRow } from "./types";

const CONFIRM_OPTIONS: readonly OptionRow[] = [
  ["--confirm-merged", "Record your answer: the branch is merged"],
  ["--confirm-open", "Record your answer: the branch is still open"],
  ["--confirm-dropped", "Record your answer: the branch is dropped"],
];

export const artifactCommands: readonly CommandHelp[] = [
  commandGroup("artifact", "Submit and publish changes."),
  {
    path: "artifact link",
    summary: "Record the delivery branch and merge state of a change",
    syntax: ["artifact link <change>... [options]"],
    description:
      "Record the delivery branch and merge state of changes. Without options, only show it.",
    args: [["<change>...", "One or more changes"]],
    options: [
      ["--repository <org/repo>", "The repository; default: this one"],
      ["--branch <branch>", "Record this delivery branch"],
      ["--direct", "Deliver on the branch without a pull request"],
      ["--not-applicable <reason>", "Record that no branch delivers the change"],
      ["--pr <url>", "Record the pull request"],
      ["--ticket <KEY>", "Use the branch name with this Jira key"],
      ["--refresh", "Check in Git whether the branch is merged"],
      ["--fetch", "Fetch first; needs --refresh"],
      ...CONFIRM_OPTIONS,
      ["--spec-base", "Record the base of the delta specs"],
      COMPANION_OPTION,
      JSON_OPTION,
    ],
  },
  {
    path: "artifact submit",
    syntax: ["artifact submit <change>... [options]", "artifact submit --drop <change>..."],
    description: "Submit finished changes for publication.",
    args: [["<change>...", "One or more changes"]],
    options: [
      ["--repository <org/repo>", "The repository; default: this one"],
      ["--branch <branch>", "Record this delivery branch"],
      ["--direct", "Deliver on the branch without a pull request"],
      ["--not-applicable <reason>", "Record that no branch delivers the change"],
      ["--skip-branch", "Submit without a branch; publication asks again"],
      ["--fetch", "Fetch the branches first"],
      ["--drop", "Take the changes back from publication"],
      COMPANION_OPTION,
      JSON_OPTION,
    ],
  },
  {
    path: "artifact pending",
    syntax: ["artifact pending [options]"],
    description: "List what waits for publication.",
    options: [
      ["--no-merge-check", "Skip the merge check and its fetches"],
      COMPANION_OPTION,
      JSON_OPTION,
    ],
  },
  {
    path: "artifact publish",
    syntax: [
      "artifact publish <target> [options]",
      "artifact publish --specs [<path>...]",
      "artifact publish --all",
    ],
    description: "Publish submitted changes or specs.",
    insteadOf: {
      "--fetch":
        'Fetch with `mate artifact link "<change>" --refresh --fetch --json`, then publish with --refresh again.',
    },
    args: [
      ["<target>", "A Delivery Group, a submitted change or a dated archive"],
      ["<path>...", "With --specs: the specs to publish"],
    ],
    options: [
      ["--specs [<path>...]", "Publish changed specs, all or only these"],
      ["--all", "Publish everything that is ready"],
      ["--refresh", "Check in Git whether the branches are merged"],
      ...CONFIRM_OPTIONS,
      ["--repository <org/repo>", "The repository a --confirm answer is for", "repeatable"],
      ["--no-push", "Commit an old archive without pushing it"],
      ["--type openspec", "The publisher; openspec is the default"],
      COMPANION_OPTION,
      JSON_OPTION,
    ],
  },
  {
    path: "artifact take",
    summary: "Take a submitted change into this checkout",
    syntax: ["artifact take <change> [options]"],
    description: "Take a submitted or shared change into this checkout.",
    args: [["<change>", "The change"]],
    options: [COMPANION_OPTION, JSON_OPTION],
  },
  {
    path: "artifact resolve",
    summary: "Resolve a publication conflict",
    syntax: ["artifact resolve <change> --capability <name> --requirement <name> --file <path>"],
    description: "Resolve a publication conflict in a submitted change.",
    args: [["<change>", "The submitted change"]],
    options: [
      ["--capability <name>", "The capability of the requirement", "repeatable"],
      ["--requirement <name>", "The requirement that conflicts", "repeatable"],
      ["--file <path>", "A file with the text it should have", "repeatable"],
      COMPANION_OPTION,
      JSON_OPTION,
    ],
    notes: ["Repeat the three options together for each requirement."],
  },
  {
    path: "artifact project",
    summary: "Show the specs after a change's dependencies",
    syntax: ["artifact project <change> [options]"],
    description: "Show the specs as they read once the change's dependencies are published.",
    args: [["<change>", "The change"]],
    options: [COMPANION_OPTION, JSON_OPTION],
  },
  {
    path: "artifact apply-context",
    summary: "Print the apply instructions of a change",
    syntax: ["artifact apply-context <change> --json [options]"],
    description: "Print the apply instructions of a change, for agents.",
    args: [["<change>", "The change"]],
    options: [
      ["--json", "Print JSON; required"],
      ["--since <digest>", "Print only the task states when nothing else changed"],
      COMPANION_OPTION,
    ],
  },
  {
    path: "artifact archive",
    summary: "Deprecated; use mate artifact submit",
    syntax: ["artifact archive <change>... [options]"],
    description: "Deprecated. Use mate artifact submit.",
    optionsOf: "artifact submit",
    insteadOf: { "--drop": "Run `mate artifact submit --drop`." },
  },
];
