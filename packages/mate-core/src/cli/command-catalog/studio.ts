import type { CommandHelp, OptionRow } from "./types";

const TERMINAL_OPTIONS: readonly OptionRow[] = [
  ["--terminal", "Add the agent terminal"],
  ["--detach-timeout <minutes>", "How long a detached terminal keeps running"],
];

export const studioCommands: readonly CommandHelp[] = [
  {
    path: "studio",
    summary: "Open the browser view",
    syntax: ["studio [options]", "studio serve --port <port> [options]"],
    description: "Open the browser view.",
    options: [...TERMINAL_OPTIONS, ["--writable", "No longer needed; Studio can always save"]],
    insteadOf: {
      "--no-open":
        "Serve without opening a browser with `mate studio serve --port <port>`, then open the address it prints.",
    },
    notes: ["Run mate studio serve --help for the server options."],
  },
  {
    path: "studio serve",
    syntax: ["studio serve --port <port> [options]"],
    description: "Serve the browser view on a fixed port, for containers and servers.",
    options: [
      ["--port <port>", "The port; required"],
      ["--host <host>", "The address to listen on; default: this machine only"],
      ...TERMINAL_OPTIONS,
      ["--token <value>", "Use a fixed access token"],
      ["--no-token", "Use no token: whoever reaches the port has full access"],
      ["--writable", "Confirm --no-token where other machines can reach Studio"],
      ["--allowed-host <host>", "Also accept this host name", "repeatable"],
      ["--public-origin <origin>", "The public address, such as https://studio.acme.example"],
      ["--companion <path>", "Use this registered companion"],
      ["--no-git", "Start terminal agents without the companion Git sync"],
      ["--profile <standard|appliance>", "The kind of deployment; default: standard"],
    ],
    notes: ["MATE_STUDIO_TOKEN sets the token without showing it in the command."],
  },
];
