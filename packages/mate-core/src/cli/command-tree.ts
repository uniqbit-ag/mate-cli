import { FRAMEWORK_NAME } from "../framework";
import { managedRuntimes, runtimesWith } from "../runtime/agent-runtimes";

/**
 * What a value completes to. `change` lists the companion's active changes, `submitted-change`
 * the submitted changes on its local inbox ref, `path` the file system, and `text` nothing.
 */
export type Slot = "change" | "submitted-change" | "path" | "text";

/** The words a value completes to: one of `values`, or what `slot` lists. */
export interface ValueSpec {
  values?: readonly string[];
  slot?: Slot;
}

/** A flag; one with `values` or `slot` takes the next word as its value. */
export interface FlagSpec extends ValueSpec {
  name: string;
  /** Also offered on every subcommand of the node that declares it. */
  inherited?: boolean;
}

export interface ArgSpec extends ValueSpec {
  /** Consumes every remaining positional word. */
  variadic?: boolean;
}

export interface CommandNode {
  kind: "command";
  name: string;
  /** Help lines rendered verbatim before the subcommands' lines. */
  usage: readonly string[];
  /** Help lines rendered verbatim after the subcommands' lines. */
  trailer?: readonly string[];
  flags?: readonly FlagSpec[];
  args?: readonly ArgSpec[];
  subcommands?: readonly TreeEntry[];
}

/** Where help inserts lines that services or plugins add; they do not complete. */
export interface PlaceholderNode {
  kind: "placeholder";
  source: "services" | "plugins";
}

export type TreeEntry = CommandNode | PlaceholderNode;

export interface CommandTree {
  commands: readonly TreeEntry[];
}

function command(
  name: string,
  usage: readonly string[],
  extra: Omit<CommandNode, "kind" | "name" | "usage"> = {},
): CommandNode {
  return { kind: "command", name, usage, ...extra };
}

const flag = (name: string): FlagSpec => ({ name });
const valued = (name: string, slot: Slot = "text"): FlagSpec => ({ name, slot });
const oneOf = (name: string, values: readonly string[]): FlagSpec => ({ name, values });
const JSON_FLAG = flag("--json");
const COMPANION = valued("--companion", "path");
const CHANGE: ArgSpec = { slot: "change" };
const CHANGES: ArgSpec = { slot: "change", variadic: true };
const TEXT: ArgSpec = { slot: "text" };
const PATH: ArgSpec = { slot: "path" };
const CONFIRM_FLAGS = ["--confirm-merged", "--confirm-open", "--confirm-dropped"].map(flag);
const DELIVERY_FLAGS = [valued("--repository"), valued("--branch"), flag("--direct")];

export function commandTree(n: string = FRAMEWORK_NAME): CommandTree {
  const sessionRuntimes = runtimesWith("sessionList");
  const triageAgents = runtimesWith("triage");
  return {
    commands: [
      command("install", [` ${n} install [--yes] [--frozen-plugins]`], {
        flags: [flag("--yes"), flag("--frozen-plugins")],
      }),
      command("companion", [], {
        subcommands: [
          command("link", [` ${n} companion link`]),
          command("setup", [` ${n} companion setup`]),
          command("register", [` ${n} companion register [path]`], { args: [PATH] }),
          command("prepare", [` ${n} companion prepare --from <bundle> [path]`], {
            flags: [valued("--from", "path")],
            args: [PATH],
          }),
          command("list", [` ${n} companion list`]),
          command("sync", [` ${n} companion sync`]),
          command("update", [` ${n} companion update [--yes]`], { flags: [flag("--yes")] }),
          command("open", [` ${n} companion open [--no-open] [--json]`], {
            flags: [flag("--no-open"), JSON_FLAG],
          }),
          command("tui", [` ${n} companion tui`]),
        ],
      }),
      command("working", [], {
        subcommands: [
          command("cleanup", [` ${n} working cleanup`]),
          command("link", [` ${n} working link --companion <path> --yes`], {
            flags: [COMPANION, flag("--yes")],
          }),
          command(
            "worktree",
            [
              ` ${n} working worktree <workset-id> [--companion <path>] [--no-install] [--json]`,
              ` ${n} working worktree --change <change> [--enter] [--take-branch] [--companion <path>] [--no-install] [--json]`,
            ],
            {
              flags: [
                valued("--change", "change"),
                flag("--enter"),
                flag("--take-branch"),
                COMPANION,
                flag("--no-install"),
                JSON_FLAG,
              ],
              args: [TEXT],
              subcommands: [
                command("prune", [` ${n} working worktree prune [--companion <path>] [--json]`], {
                  flags: [COMPANION, JSON_FLAG],
                }),
              ],
            },
          ),
        ],
      }),
      command("wrap", [` ${n} wrap [--companion PATH]`], { flags: [COMPANION] }),
      command("unwrap", [` ${n} unwrap`]),
      command("session", [], {
        subcommands: [
          command("prepare", [` ${n} session prepare --repo <dir> [--json] [--sync]`], {
            flags: [valued("--repo", "path"), JSON_FLAG, flag("--sync")],
          }),
          command("context", [` ${n} session context --repo <dir> [--json]`], {
            flags: [valued("--repo", "path"), JSON_FLAG],
          }),
          command(
            "add",
            [
              ` ${n} session add --runtime <${sessionRuntimes.join("|")}> --id <id> --cwd <dir> --json`,
            ],
            {
              flags: [
                oneOf("--runtime", sessionRuntimes),
                valued("--id"),
                valued("--cwd", "path"),
                JSON_FLAG,
              ],
            },
          ),
          command("list", [` ${n} session list --json`], { flags: [JSON_FLAG] }),
          command("remove", [` ${n} session remove <id> --json`], {
            flags: [JSON_FLAG],
            args: [TEXT],
          }),
          command("stop", [` ${n} session stop <id> --json`], { flags: [JSON_FLAG], args: [TEXT] }),
        ],
      }),
      command("hub", [], {
        subcommands: [
          command("init", [` ${n} hub init [folder]`], { args: [PATH] }),
          command("add", [` ${n} hub add [source] [--id ID] [--path PATH]`], {
            flags: [valued("--id"), valued("--path", "path")],
            args: [PATH],
          }),
          command("sync", [` ${n} hub sync [--json] (companions + hub plugins)`], {
            flags: [JSON_FLAG],
          }),
        ],
      }),
      command("artifact", [], {
        flags: [{ ...COMPANION, inherited: true }],
        trailer: [
          ` ${n} artifact <subcommand> ... [--companion <path>]   in that Linked Companion, for this command`,
        ],
        subcommands: [
          command(
            "publish",
            [
              ` ${n} artifact publish <group|change|anchor>|--specs [<path>...]|--all [--refresh]`,
              "   [--confirm-merged|--confirm-open|--confirm-dropped [--repository <org/repo>]...] [--type openspec] [--no-push] [--json]",
              "   target: a Delivery Group or submitted change, or a dated archive anchor of an earlier Mate",
            ],
            {
              flags: [
                flag("--specs"),
                flag("--all"),
                flag("--refresh"),
                ...CONFIRM_FLAGS,
                valued("--repository"),
                oneOf("--type", ["openspec"]),
                flag("--no-push"),
                JSON_FLAG,
              ],
              args: [CHANGES],
            },
          ),
          command("pending", [` ${n} artifact pending [--no-merge-check] [--json]`], {
            flags: [flag("--no-merge-check"), JSON_FLAG],
          }),
          command(
            "link",
            [
              ` ${n} artifact link <change>... [--repository <org/repo>] [--branch <b> [--direct]]`,
              "   [--not-applicable <reason>] [--pr <url>] [--ticket <KEY>] [--refresh]",
              "   [--confirm-merged|--confirm-open|--confirm-dropped] [--spec-base] [--json]",
            ],
            {
              flags: [
                ...DELIVERY_FLAGS,
                valued("--not-applicable"),
                valued("--pr"),
                valued("--ticket"),
                flag("--refresh"),
                ...CONFIRM_FLAGS,
                flag("--spec-base"),
                JSON_FLAG,
              ],
              args: [CHANGES],
            },
          ),
          command(
            "submit",
            [
              ` ${n} artifact submit <change>... [--repository <org/repo>]`,
              "   [--branch <b> [--direct]|--not-applicable <reason>|--skip-branch] [--fetch] [--json]",
              ` ${n} artifact submit --drop <change>... [--json]`,
            ],
            {
              flags: [
                ...DELIVERY_FLAGS,
                valued("--not-applicable"),
                flag("--skip-branch"),
                flag("--fetch"),
                flag("--drop"),
                JSON_FLAG,
              ],
              args: [CHANGES],
            },
          ),
          command(
            "take",
            [
              ` ${n} artifact take <change> [--json]   a submitted or shared change into this checkout`,
            ],
            { flags: [JSON_FLAG], args: [{ slot: "submitted-change" }] },
          ),
          command(
            "archive",
            [` ${n} artifact archive <change> [options] (deprecated alias of artifact submit)`],
            { args: [CHANGES] },
          ),
          command(
            "resolve",
            [
              ` ${n} artifact resolve <change> (--capability <c> --requirement <name> --file <path>)...`,
              "   [--json]   one triple per stale requirement of the change",
            ],
            {
              flags: [
                valued("--capability"),
                valued("--requirement"),
                valued("--file", "path"),
                JSON_FLAG,
              ],
              args: [CHANGE],
            },
          ),
          command("project", [` ${n} artifact project <change> [--json]`], {
            flags: [JSON_FLAG],
            args: [CHANGE],
          }),
          command(
            "apply-context",
            [` ${n} artifact apply-context <change> --json [--since <digest>]`],
            { flags: [JSON_FLAG, valued("--since")], args: [CHANGE] },
          ),
        ],
      }),
      command("workflow", [], {
        flags: [{ ...COMPANION, inherited: true }],
        trailer: [
          ` ${n} workflow <subcommand> ... [--companion <path>]   in that Linked Companion, for this command`,
        ],
        subcommands: [
          command(
            "steps",
            [
              ` ${n} workflow steps <stage> [--workflow <name>] [--json]   a Delivery Path stage's steps, entry and next stage`,
            ],
            { flags: [valued("--workflow"), JSON_FLAG], args: [TEXT] },
          ),
          command(
            "done",
            [
              ` ${n} workflow done <skill> [<change>] [--workflow <name>] [--json]   record a finished step; prints the next`,
            ],
            { flags: [valued("--workflow"), JSON_FLAG], args: [TEXT, CHANGE] },
          ),
          command(
            "next",
            [
              ` ${n} workflow next <change> [--after <skill>] [--json]   the stage a change is at and its next actions`,
            ],
            { flags: [valued("--after"), JSON_FLAG], args: [CHANGE] },
          ),
          command(
            "list",
            [` ${n} workflow list [--json]   the companion's Delivery Paths and their stages`],
            { flags: [JSON_FLAG] },
          ),
          command(
            "branch",
            [
              ` ${n} workflow branch [<branch>] [--json]   the changes a branch delivers, their Workset, Ticket and recorded steps`,
            ],
            { flags: [JSON_FLAG], args: [TEXT] },
          ),
          command(
            "trust",
            [
              ` ${n} workflow trust [--json]   approve the run: commands the companion's workflow declares`,
            ],
            { flags: [JSON_FLAG] },
          ),
        ],
      }),
      command("doctor", [` ${n} doctor`]),
      command("friction", [], {
        subcommands: [
          command("on", [
            ` ${n} friction on    record Mate's friction on this machine (off by default)`,
          ]),
          command("off", [` ${n} friction off   stop recording; the records stay`]),
          command("status", [` ${n} friction status [--json]`], { flags: [JSON_FLAG] }),
          command(
            "list",
            [` ${n} friction list [--days N] [--all] [--state open|handled|all] [--json]`],
            {
              flags: [
                valued("--days"),
                flag("--all"),
                oneOf("--state", ["open", "handled", "all"]),
                JSON_FLAG,
              ],
            },
          ),
          command(
            "report",
            [
              ` ${n} friction report [<event-id>] --kind <bug|unclear|missing> --expected <text>`,
              "   [--cost <blocker|detour|papercut>] [--subject <type>[:<name>]] [--evidence <text>]",
              "   [--workaround <text>] [--json]",
            ],
            {
              flags: [
                oneOf("--kind", ["bug", "unclear", "missing"]),
                valued("--expected"),
                oneOf("--cost", ["blocker", "detour", "papercut"]),
                valued("--subject"),
                valued("--evidence"),
                valued("--workaround"),
                JSON_FLAG,
              ],
              args: [TEXT],
            },
          ),
          command(
            "mark",
            [
              ` ${n} friction mark <fingerprint|report-id> --state <open|fixed|reported|dismissed>`,
              "   [--note <text>] [--link <url>] [--json]",
            ],
            {
              flags: [
                oneOf("--state", ["open", "fixed", "reported", "dismissed"]),
                valued("--note"),
                valued("--link"),
                JSON_FLAG,
              ],
              args: [TEXT],
            },
          ),
        ],
      }),
      command(
        "triage",
        [
          ` ${n} triage ["<fingerprint|report-id>"] [--agent <${triageAgents.join("|")}>] [--no-launch]`,
        ],
        { flags: [oneOf("--agent", triageAgents), flag("--no-launch")], args: [TEXT] },
      ),
      command("report", [` ${n} report [--days N] [--input FILE|-] [--json]`], {
        flags: [valued("--days"), valued("--input", "path"), JSON_FLAG],
      }),
      command("studio", [` ${n} studio [--writable] [--terminal] [--detach-timeout <minutes>]`], {
        flags: [flag("--writable"), flag("--terminal"), valued("--detach-timeout")],
        subcommands: [
          command(
            "serve",
            [
              ` ${n} studio serve --port <port> [--host <host>] [--writable] [--terminal]`,
              "   [--detach-timeout <minutes>] [--token <value> | --no-token] [--allowed-host <host>]",
              "   [--public-origin <origin>] [--companion <path>] [--no-git]",
              "   [--profile standard|appliance]",
            ],
            {
              flags: [
                valued("--port"),
                valued("--host"),
                flag("--writable"),
                flag("--terminal"),
                valued("--detach-timeout"),
                valued("--token"),
                flag("--no-token"),
                valued("--allowed-host"),
                valued("--public-origin"),
                COMPANION,
                flag("--no-git"),
                oneOf("--profile", ["standard", "appliance"]),
              ],
            },
          ),
        ],
      }),
      { kind: "placeholder", source: "services" },
      command("config", [` ${n} config`]),
      command("completion", [` ${n} completion <zsh|bash|powershell>`], {
        args: [{ values: ["zsh", "bash", "powershell"] }],
      }),
      command("vscode", [], {
        subcommands: [
          command(
            "setup",
            [` ${n} vscode setup [--editor code|cursor] [--vsix <path>] [--if-installed]`],
            {
              flags: [
                oneOf("--editor", ["code", "cursor"]),
                valued("--vsix", "path"),
                flag("--if-installed"),
              ],
            },
          ),
        ],
      }),
      ...managedRuntimes().map((runtime) =>
        command(
          runtime,
          [` ${n} ${runtime} [args...] (after --: --no-git, --companion, --yes no-op)`],
          {
            flags: [flag("--no-git"), COMPANION, flag("--yes")],
          },
        ),
      ),
      command("cap", [], {
        subcommands: [command("openspec", [` ${n} cap openspec <subcommand> [args...]`])],
      }),
      command("plugin", [], {
        subcommands: [
          command("install", [` ${n} plugin install [--local] <package>[@version]`], {
            flags: [flag("--local")],
            args: [PATH],
          }),
        ],
      }),
      { kind: "placeholder", source: "plugins" },
      command("update", [` ${n} update`, ` ${n} update --check`], { flags: [flag("--check")] }),
    ],
  };
}

export function isCommand(entry: TreeEntry): entry is CommandNode {
  return entry.kind === "command";
}

export function topLevelCommandNames(tree: CommandTree): string[] {
  return tree.commands.filter(isCommand).map((node) => node.name);
}
