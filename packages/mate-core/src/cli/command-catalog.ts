import {
  AGENT_RUNTIMES,
  managedRuntimes,
  runtimesWith,
  type ManagedRuntimeId,
} from "../runtime/agent-runtimes";

/** A command, argument or option, and what it does. Commands are written without the `mate` prefix. */
export type HelpRow = readonly [name: string, text: string];

export interface CommandHelp {
  /** The words after `mate`, such as `companion link`. */
  path: string;
  /** Text in the list of the command's group. */
  summary?: string;
  syntax: readonly string[];
  description: string;
  /** Has subcommands: its help lists the entries below it instead of options. */
  group?: boolean;
  args?: readonly HelpRow[];
  options?: readonly HelpRow[];
  details?: { title: string; rows: readonly HelpRow[] };
  notes?: readonly string[];
}

const RUNTIME_NAMES: Partial<Record<ManagedRuntimeId, string>> = { claude: "Claude Code" };

function runtimeName(runtime: ManagedRuntimeId): string {
  return RUNTIME_NAMES[runtime] ?? AGENT_RUNTIMES.find(({ id }) => id === runtime)!.label;
}

function launchHelp(runtime: ManagedRuntimeId): CommandHelp {
  return {
    path: runtime,
    syntax: [`${runtime} [agent options] [-- mate options]`],
    description: `Start ${runtimeName(runtime)} with the companion.`,
    options: [
      ["--no-git", "Skip the companion Git sync"],
      ["--companion", "Start in the companion instead of a repository"],
      ["--yes", "Accepted for scripts; has no effect"],
    ],
    notes: [
      `These options count only after --, for example mate ${runtime} -- --no-git.`,
      `All other options go to the agent. Its own help: mate ${runtime} --help`,
    ],
  };
}

/** `mate help` in order; plugin and service commands join the last group. */
export const OVERVIEW: readonly { title: string; rows: readonly HelpRow[] }[] = [
  {
    title: "Start",
    rows: [
      ["install", "Install and check what mate needs"],
      ["companion setup", "Set up a companion"],
      ["companion link", "Connect this repository to a companion"],
      ...managedRuntimes().map((runtime): HelpRow => [
        runtime,
        `Start ${runtimeName(runtime)} with the companion`,
      ]),
    ],
  },
  {
    title: "Work",
    rows: [
      ["companion open", "Open the workspace in your editor"],
      ["companion sync", "Sync the companion with Git"],
      ["working", "Manage worktrees and this repository's link"],
      ["wrap", "Let sessions you start yourself use the companion"],
      ["unwrap", "Undo mate wrap"],
      ["artifact", "Submit and publish changes"],
      ["workflow", "Show and record the steps of a change"],
    ],
  },
  {
    title: "Inspect",
    rows: [
      ["doctor", "Check this setup"],
      ["studio", "Open the browser view"],
      ["report", "Show token usage and cost"],
      ["friction", "Record and list problems with mate"],
      ["triage", "Hand a mate problem to your agent"],
      ["companion list", "List companions and their linked repositories"],
    ],
  },
  {
    title: "Maintain",
    rows: [
      ["update", "Update mate"],
      ["companion update", "Update the companion's mate files"],
      ["config", "Open the global configuration folder"],
      ["plugin", "Install a plugin"],
      ["vscode", "Install the editor extension"],
      ["hub", "Manage a companion hub"],
      ["session", "Session commands for editors and scripts"],
    ],
  },
  { title: "Capabilities", rows: [["cap openspec", "Run OpenSpec for the companion"]] },
];

export const COMMAND_CATALOG: readonly CommandHelp[] = [
  {
    path: "install",
    syntax: ["install [options]"],
    description: "Install and check what mate needs.",
    options: [
      ["--yes", "Skip the confirmation; needed without a terminal"],
      ["--with <capability>", "Also install a tool the companion recommends; repeatable"],
      ["--without <capability>", "Decline a recommended tool; repeatable"],
      ["--frozen-plugins", "Install plugins exactly from the lockfiles; ignore local plugins"],
    ],
  },
  {
    path: "companion",
    description: "Set up, link and maintain companions.",
    group: true,
    syntax: ["companion <command>"],
  },
  {
    path: "companion link",
    summary: "Connect this repository to a companion",
    syntax: ["companion link [options]"],
    description: "Connect this repository to a companion. Without options, mate asks.",
    options: [
      ["--companion <path>", "Link this companion, which must be on disk; needs --yes"],
      ["--yes", "Link without questions; needs --companion"],
    ],
  },
  {
    path: "companion setup",
    summary: "Create or reconfigure a companion",
    syntax: ["companion setup [options]"],
    description: "Create or reconfigure a companion. Without options, mate asks.",
    options: [
      ["--allowed-agent <agent>", "Allow an agent, such as claude; repeatable"],
      ["--package-manager <name>", "Allow a package manager, such as bun; repeatable"],
      ["--capability <name>", "Enable a capability, such as openspec; repeatable"],
      ["--git-mode <auto|default>", "auto lets mate sync the companion with Git"],
      ["--ticket <none|jira>", "Ticket format of branch names; needs openspec"],
    ],
    notes: ["One option is enough to skip all questions."],
  },
  {
    path: "companion list",
    summary: "List companions and their linked repositories",
    syntax: ["companion list [options]"],
    description: "List companions. In a companion, list its linked repositories.",
    options: [["--json", "Print JSON"]],
  },
  {
    path: "companion open",
    summary: "Open the workspace in your editor",
    syntax: ["companion open [options]"],
    description: "Prepare the workspace and open it in your editor.",
    options: [
      ["--no-open", "Prepare the workspace only"],
      ["--json", "Print JSON"],
    ],
  },
  {
    path: "companion sync",
    summary: "Sync the companion with Git",
    syntax: ["companion sync"],
    description: "Sync the companion with its Git upstream.",
  },
  {
    path: "companion update",
    summary: "Update the companion's mate files",
    syntax: ["companion update [options]"],
    description: "Update the companion's mate files to the newest stable mate.",
    options: [["--yes", "Commit and push without asking"]],
  },
  {
    path: "companion tui",
    summary: "Open a shell in the companion",
    syntax: ["companion tui"],
    description: "Open a shell in the companion.",
  },
  {
    path: "companion register",
    summary: "Register a companion folder on this machine",
    syntax: ["companion register [path]"],
    description: "Register a companion folder on this machine.",
    args: [["[path]", "The companion folder; default: this folder"]],
  },
  {
    path: "companion prepare",
    summary: "Copy prebuilt dependencies into a companion",
    syntax: ["companion prepare --from <bundle> [path]"],
    description: "Copy prebuilt dependencies into a companion, without a package manager.",
    args: [["[path]", "The companion folder; default: this folder"]],
    options: [["--from <bundle>", "The fully installed bundle to copy; required"]],
  },
  {
    path: "working",
    description: "Manage worktrees and this repository's link.",
    group: true,
    syntax: ["working <command>"],
  },
  {
    path: "working worktree",
    summary: "Create worktrees for a Workset or a change",
    syntax: [
      "working worktree <workset-id> [options]",
      "working worktree --change <change> [options]",
    ],
    description: "Create a Git worktree in each repository of a Workset.",
    args: [["<workset-id>", "The Workset"]],
    options: [
      ["--change <change>", "Use the Workset of this change"],
      ["--enter", "Record the branch and say how to enter; needs --change"],
      ["--take-branch", "Move the branch out of the main checkout; needs --change"],
      ["--ticket <KEY>", "Put a Jira key into the branch name"],
      ["--no-install", "Skip the dependency install"],
      ["--companion <path>", "Use this linked companion, when the repository has several"],
      ["--json", "Print JSON"],
    ],
  },
  {
    path: "working worktree prune",
    summary: "Remove the worktrees of finished Worksets",
    syntax: ["working worktree prune [options]"],
    description: "Remove the worktrees of finished Worksets. Worktrees with open work stay.",
    options: [
      ["--companion <path>", "Use this linked companion, when the repository has several"],
      ["--json", "Print JSON"],
    ],
  },
  {
    path: "working link",
    summary: "Link this repository from a script",
    syntax: ["working link --companion <path> --yes"],
    description: "Link this repository from a script. By hand, use mate companion link.",
    options: [
      ["--companion <path>", "The companion to link; required"],
      ["--yes", "Link without questions; required"],
    ],
  },
  {
    path: "working cleanup",
    summary: "Remove mate's local files from this repository",
    syntax: ["working cleanup"],
    description: "Remove mate's local files from this repository.",
    notes: ["Tracked files stay untouched. The next link or launch recreates what it needs."],
  },
  {
    path: "wrap",
    syntax: ["wrap [options]"],
    description: "Let sessions you start yourself use the companion.",
    options: [["--companion <path>", "Use this linked companion, when the repository has several"]],
    notes: ["mate claude and the other launch commands wrap the repository themselves."],
  },
  {
    path: "unwrap",
    syntax: ["unwrap"],
    description: "Undo mate wrap. The link to the companion stays.",
    notes: ["The next launch, such as mate claude, wraps the repository again."],
  },
  {
    path: "artifact",
    description: "Submit and publish changes.",
    group: true,
    syntax: ["artifact <command>"],
  },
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
      ["--confirm-merged", "Record your answer: the branch is merged"],
      ["--confirm-open", "Record your answer: the branch is still open"],
      ["--confirm-dropped", "Record your answer: the branch is dropped"],
      ["--spec-base", "Record the base of the delta specs"],
      ["--companion <path>", "Use this linked companion for this command only"],
      ["--json", "Print JSON"],
    ],
  },
  {
    path: "artifact submit",
    summary: "Submit finished changes for publication",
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
      ["--companion <path>", "Use this linked companion for this command only"],
      ["--json", "Print JSON"],
    ],
  },
  {
    path: "artifact pending",
    summary: "List what waits for publication",
    syntax: ["artifact pending [options]"],
    description: "List what waits for publication.",
    options: [
      ["--no-merge-check", "Skip the merge check and its fetches"],
      ["--companion <path>", "Use this linked companion for this command only"],
      ["--json", "Print JSON"],
    ],
  },
  {
    path: "artifact publish",
    summary: "Publish submitted changes or specs",
    syntax: [
      "artifact publish <target> [options]",
      "artifact publish --specs [<path>...]",
      "artifact publish --all",
    ],
    description: "Publish submitted changes or specs.",
    args: [["<target>", "A Delivery Group, a submitted change or a dated archive"]],
    options: [
      ["--specs [<path>...]", "Publish changed specs, all or only these"],
      ["--all", "Publish everything that is ready"],
      ["--refresh", "Check in Git whether the branches are merged"],
      ["--confirm-merged", "Record your answer: the branch is merged"],
      ["--confirm-open", "Record your answer: the branch is still open"],
      ["--confirm-dropped", "Record your answer: the branch is dropped"],
      ["--no-push", "Commit an old archive without pushing it"],
      ["--type openspec", "The publisher; openspec is the default"],
      ["--companion <path>", "Use this linked companion for this command only"],
      ["--json", "Print JSON"],
    ],
  },
  {
    path: "artifact take",
    summary: "Take a submitted change into this checkout",
    syntax: ["artifact take <change> [options]"],
    description: "Take a submitted or shared change into this checkout.",
    args: [["<change>", "The change"]],
    options: [
      ["--companion <path>", "Use this linked companion for this command only"],
      ["--json", "Print JSON"],
    ],
  },
  {
    path: "artifact resolve",
    summary: "Resolve a publication conflict",
    syntax: ["artifact resolve <change> --capability <name> --requirement <name> --file <path>"],
    description: "Resolve a publication conflict in a submitted change.",
    args: [["<change>", "The submitted change"]],
    options: [
      ["--capability <name>", "The capability of the requirement"],
      ["--requirement <name>", "The requirement that conflicts"],
      ["--file <path>", "A file with the text it should have"],
      ["--companion <path>", "Use this linked companion for this command only"],
      ["--json", "Print JSON"],
    ],
    notes: ["Repeat the three options together for each requirement."],
  },
  {
    path: "artifact project",
    summary: "Show the specs after a change's dependencies",
    syntax: ["artifact project <change> [options]"],
    description: "Show the specs as they read once the change's dependencies are published.",
    args: [["<change>", "The change"]],
    options: [
      ["--companion <path>", "Use this linked companion for this command only"],
      ["--json", "Print JSON"],
    ],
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
      ["--companion <path>", "Use this linked companion for this command only"],
    ],
  },
  {
    path: "artifact archive",
    summary: "Deprecated; use mate artifact submit",
    syntax: ["artifact archive <change> [options]"],
    description: "Deprecated. Use mate artifact submit.",
  },
  {
    path: "workflow",
    description: "Show and record the steps of a change.",
    group: true,
    syntax: ["workflow <command>"],
  },
  {
    path: "workflow next",
    summary: "Show where a change stands and what comes next",
    syntax: ["workflow next <change> [options]"],
    description: "Show where a change stands and what comes next.",
    args: [["<change>", "The change"]],
    options: [
      ["--after <skill>", "Show what comes after this step"],
      ["--companion <path>", "Use this linked companion for this command only"],
      ["--json", "Print JSON"],
    ],
  },
  {
    path: "workflow steps",
    summary: "Show the steps of a stage",
    syntax: ["workflow steps <stage> [options]"],
    description: "Show the steps of a stage and the next stage.",
    args: [["<stage>", "The stage, such as apply"]],
    options: [
      ["--workflow <name>", "Use this Delivery Path"],
      ["--companion <path>", "Use this linked companion for this command only"],
      ["--json", "Print JSON"],
    ],
  },
  {
    path: "workflow done",
    summary: "Record a finished step",
    syntax: ["workflow done <skill> [<change>] [options]"],
    description: "Record a finished step and show what comes next.",
    args: [
      ["<skill>", "The skill that finished"],
      ["<change>", "The change; leave it out before one exists"],
    ],
    options: [
      ["--workflow <name>", "Use this Delivery Path"],
      ["--companion <path>", "Use this linked companion for this command only"],
      ["--json", "Print JSON"],
    ],
  },
  {
    path: "workflow list",
    summary: "List the companion's Delivery Paths",
    syntax: ["workflow list [options]"],
    description: "List the companion's Delivery Paths and their stages.",
    options: [
      ["--companion <path>", "Use this linked companion for this command only"],
      ["--json", "Print JSON"],
    ],
  },
  {
    path: "workflow branch",
    summary: "Show the changes a branch delivers",
    syntax: ["workflow branch [<branch>] [options]"],
    description: "Show the changes a branch delivers.",
    args: [["<branch>", "The branch; default: the current one"]],
    options: [
      ["--companion <path>", "Use this linked companion for this command only"],
      ["--json", "Print JSON"],
    ],
  },
  {
    path: "workflow trust",
    summary: "Approve the commands the workflow runs",
    syntax: ["workflow trust [options]"],
    description: "Approve the commands the companion's workflow runs.",
    options: [
      ["--companion <path>", "Use this linked companion for this command only"],
      ["--json", "Print JSON and approve nothing"],
    ],
  },
  {
    path: "doctor",
    syntax: ["doctor [options]"],
    description: "Check this setup.",
    options: [
      ["--json", "Print JSON"],
      ["--frozen-plugins", "Check without this machine's local plugins"],
    ],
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
  {
    path: "studio",
    syntax: ["studio [options]", "studio serve --port <port> [options]"],
    description: "Open the browser view. It is read-only without --writable.",
    options: [
      ["--writable", "Allow changes"],
      ["--terminal", "Add the agent terminal; needs --writable"],
      ["--detach-timeout <minutes>", "How long a detached terminal keeps running"],
    ],
    notes: ["Run mate studio serve --help for the server options."],
  },
  {
    path: "studio serve",
    syntax: ["studio serve --port <port> [options]"],
    description: "Serve the browser view on a fixed port, for containers and servers.",
    options: [
      ["--port <port>", "The port; required"],
      ["--host <host>", "The address to listen on; default: this machine only"],
      ["--writable", "Allow changes"],
      ["--terminal", "Add the agent terminal; needs --writable"],
      ["--detach-timeout <minutes>", "How long a detached terminal keeps running"],
      ["--token <value>", "Use a fixed access token"],
      ["--no-token", "Use no token: whoever reaches the port has full access"],
      ["--allowed-host <host>", "Also accept this host name; repeatable"],
      ["--public-origin <origin>", "The public address, such as https://studio.acme.example"],
      ["--companion <path>", "Use this registered companion"],
      ["--no-git", "Start terminal agents without the companion Git sync"],
      ["--profile <name>", "standard or appliance; default: standard"],
    ],
    notes: ["MATE_STUDIO_TOKEN sets the token without showing it in the command."],
  },
  {
    path: "report",
    syntax: ["report [options]"],
    description: "Show token usage and cost of the companion and its repositories, as JSON.",
    options: [
      ["--days <n>", "Number of days, 1 to 365; default: 7"],
      ["--input <file|->", "Turn this report file, or stdin, into an HTML report"],
      ["--json", "With --input: check the report only, without HTML"],
    ],
    notes: ["--days and --input cannot be combined."],
  },
  {
    path: "friction",
    description: "Record and list problems with mate.",
    group: true,
    syntax: ["friction <command>"],
  },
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
    options: [["--json", "Print JSON"]],
  },
  {
    path: "friction list",
    summary: "List recorded problems",
    syntax: ["friction list [options]"],
    description: "List recorded problems.",
    options: [
      ["--days <n>", "Number of days, up to 90; default: 30"],
      ["--all", "Include every companion on this machine"],
      ["--state <open|handled|all>", "Which problems to list; default: open"],
      ["--json", "Print JSON"],
    ],
  },
  {
    path: "friction report",
    summary: "Report a problem",
    syntax: ["friction report [<event-id>] --kind <kind> --expected <text> [options]"],
    description: "Report a problem with mate.",
    args: [["<event-id>", "The recorded problem; leave it out for a free report"]],
    options: [
      ["--kind <bug|unclear|missing>", "What went wrong; required"],
      ["--expected <text>", "What you expected; required"],
      ["--subject <type>[:<name>]", "What it is about; required for a free report"],
      ["--evidence <text>", "What you saw; required for a free report"],
      ["--cost <blocker|detour|papercut>", "How much it cost you"],
      ["--workaround <text>", "What you did instead"],
      ["--json", "Print JSON"],
    ],
    notes: ["Subject types: command, hook, skill, guidance, capability, docs."],
  },
  {
    path: "friction mark",
    summary: "Mark a problem as handled",
    syntax: ["friction mark <target> --state <state> [options]"],
    description: "Mark a problem as handled.",
    args: [["<target>", "A fingerprint from mate friction list, or a report id"]],
    options: [
      ["--state <state>", "open, fixed, reported or dismissed; required"],
      ["--note <text>", "Why"],
      ["--link <url>", "The issue; needs --state reported"],
      ["--json", "Print JSON"],
    ],
  },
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
  {
    path: "update",
    syntax: ["update [options]"],
    description: "Update mate, then run mate install.",
    options: [
      ["--check", "Only check; exits with 1 when an update exists"],
      ["--yes", "Skip the confirmation"],
    ],
  },
  {
    path: "config",
    syntax: ["config [options]"],
    description: "Open the global configuration folder.",
    options: [["--vscode", "Open it in VS Code"]],
  },
  { path: "plugin", description: "Install plugins.", group: true, syntax: ["plugin <command>"] },
  {
    path: "plugin install",
    summary: "Declare a plugin and install it",
    syntax: ["plugin install <package>[@version] [options]"],
    description: "Declare a plugin in the companion and install it.",
    args: [["<package>", "The npm package; default version: latest"]],
    options: [["--local", "Only on this machine, without a trace in the companion"]],
  },
  {
    path: "vscode",
    description: "Install the editor extension.",
    group: true,
    syntax: ["vscode <command>"],
  },
  {
    path: "vscode setup",
    summary: "Install the mate extension into VS Code and Cursor",
    syntax: ["vscode setup [options]"],
    description: "Install the mate extension into VS Code and Cursor.",
    options: [
      ["--editor <code|cursor>", "Only into this editor"],
      ["--vsix <path>", "Install this file instead of downloading"],
      ["--if-installed", "Only into editors that already have the extension"],
    ],
  },
  { path: "hub", description: "Manage a companion hub.", group: true, syntax: ["hub <command>"] },
  {
    path: "hub init",
    summary: "Create a hub",
    syntax: ["hub init [folder]"],
    description: "Create a hub.",
    args: [["[folder]", "The hub folder; default: this folder"]],
  },
  {
    path: "hub add",
    summary: "Add a companion to the hub",
    syntax: ["hub add [source] [options]"],
    description: "Add a companion to the hub.",
    args: [["[source]", "A folder or a Git URL; without it, mate asks"]],
    options: [
      ["--id <id>", "The name in the hub"],
      ["--path <path>", "The folder in the hub"],
      ["--ref <ref>", "The Git branch or tag, for a Git URL"],
    ],
  },
  {
    path: "hub sync",
    summary: "Sync the companions and plugins of the hub",
    syntax: ["hub sync [options]"],
    description: "Sync the companions and plugins of the hub.",
    options: [["--json", "Print JSON"]],
  },
  {
    path: "session",
    description: "Session commands for editors and scripts.",
    group: true,
    syntax: ["session <command>"],
  },
  {
    path: "session prepare",
    summary: "Prepare a wrapped repository for a session",
    syntax: ["session prepare --repo <dir> [options]"],
    description: "Prepare a wrapped repository for a session, without starting an agent.",
    options: [
      ["--repo <dir>", "The repository; required"],
      ["--sync", "Sync the companion with Git first"],
      ["--json", "Print JSON"],
    ],
  },
  {
    path: "session context",
    summary: "Show the companion and policy of a folder",
    syntax: ["session context --repo <dir> [options]"],
    description: "Show the companion and policy of a folder. Changes nothing.",
    options: [
      ["--repo <dir>", "The folder; required"],
      ["--json", "Print JSON"],
    ],
  },
  {
    path: "session list",
    summary: "List the recorded sessions",
    syntax: ["session list --json"],
    description: "List the recorded sessions.",
    options: [["--json", "Print JSON"]],
  },
  {
    path: "session add",
    summary: "Record a session",
    syntax: ["session add --runtime <agent> --id <id> --cwd <dir> --json"],
    description: "Record a session.",
    options: [
      [`--runtime <${runtimesWith("sessionList").join("|")}>`, "The agent; required"],
      ["--id <id>", "The session id; required"],
      ["--cwd <dir>", "The folder of the session; required"],
      ["--origin <origin>", "editor, managed or unmanaged; default: editor"],
      ["--json", "Print JSON"],
    ],
  },
  {
    path: "session remove",
    summary: "Remove a session from the list",
    syntax: ["session remove <id> --json"],
    description: "Remove a session from the list.",
    args: [["<id>", "The session id"]],
    options: [["--json", "Print JSON"]],
  },
  {
    path: "session stop",
    summary: "Stop a session",
    syntax: ["session stop <id> --json"],
    description: "Stop a session.",
    args: [["<id>", "The session id"]],
    options: [["--json", "Print JSON"]],
  },
  {
    path: "cap",
    syntax: ["cap <capability> <command> [args...]"],
    description: "Run a tool of a capability for the companion.",
    group: true,
    notes: ["Run mate cap openspec --help for the OpenSpec help."],
  },
  {
    path: "cap openspec",
    summary: "Run OpenSpec for the companion",
    syntax: ["cap openspec <command> [args...]"],
    description: "Run OpenSpec for the companion.",
    args: [["<command> [args...]", "The OpenSpec command and its arguments"]],
    notes: ["Run mate cap openspec --help for the OpenSpec help."],
  },
  ...managedRuntimes().map(launchHelp),
];
