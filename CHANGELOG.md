# Changelog

## Unreleased

### Studio has no agent terminal any more (breaking)

- Studio no longer starts Claude Code or OpenCode sessions. **Work** and **Specs** keep the prompts to copy, one button each for Claude Code and OpenCode when the companion allows the runtime and has the skill, and one button without a runtime name when it allows pi or Antigravity CLI: paste them into a session you start with `mate claude`, `mate opencode`, `mate pi` or `mate agy`. The read-only Chat stays.
- `mate studio` and `mate studio serve` still accept `--terminal` and `--detach-timeout`; both do nothing and print a note. `studio.terminal.agent` in `framework.yaml` still loads and has no effect.
- `mate report` always writes a local file. Its receipt no longer has the delivery kind `studio`, and `MATE_STUDIO_REPORT_URL` and `MATE_STUDIO_REPORT_TOKEN` are ignored. `POST /api/reports` is gone; service plugins publish through `host.reports.publish`, which now also tells open pages, refuses more than 10 MiB of HTML and cuts titles to 200 characters.
- Service plugins: `host.terminal` stays but reports no terminal and no sessions; Studio ignores `worksetSessions` and `pluginTerminals`, and `@uniqbit/mate-core/plugin-api` no longer exports their types. The service API version stays `1`. Studio pings their WebSockets and closes one that stops answering.
- **Work** offers no prompt for work you may not start, for example because a colleague claimed it, none to apply a change whose plan is incomplete (the card says what is missing), and none for delivered work. When `framework.yaml` is missing, broken or allows no agent mate can start, or the allowed agents lack the skills a view needs, **Work** and **Specs** say so and how to fix it; **Work** stays silent about skills in a companion without the openspec capability. When only the skill one card needs is missing, that card names it. An idea whose open changes no longer exist keeps its propose prompt, also when its other changes are published; when one of them is on the inbox, the card names `mate artifact take` instead. A change on the inbox does not block the changes you have here. When the companion's changes, or only its published ones, cannot be read, **Work** keeps the prompts of ideas without a change, and the other cards, finished ones included, say why they have none and cannot be shared. A change that skips its specs (`skip_specs: true`) now reaches review and apply in **Work**, and the Overview shows its specs as skipped and leaves them out of the progress.
- **Continue manually** names the change of each prompt when a Workset has several, and what keeps the others from a prompt. In `@uniqbit/mate-core/studio`, a `WorkResult` carries `offers` instead of `prompts`.
- `@uniqbit/mate-core/studio` no longer exports `TerminalAgent` (use `PromptAgent`), `TERMINAL_SESSIONS_ROUTE`, `TERMINAL_SESSIONS_END_ROUTE`, `TERMINAL_SOCKET_ROUTE` and `TERMINAL_WASM`.

### mate publishes no container image any more (breaking)

- The appliance image `mate-appliance` and its setup are gone. Published images stay available but get no updates. Run `mate studio serve` instead, behind a proxy with TLS when others need to reach it.
- `bun run appliance:local` and its `down`, `reset` and `logs` are gone. To remove a leftover local appliance with its volumes, which hold its agent logins and its companion checkout: run `docker compose --file apps/mate-container/.local/compose.yaml down --volumes` (or `podman compose`) in the repository root, and delete `apps/mate-container/.local/` only after that succeeds.
- **`mate studio serve --profile` is gone** and refused as an unknown option, with a hint to remove it. Engineering and Analysis are both always offered, and Chat only on a Studio that listens on localhost alone.
- `@uniqbit/mate-core/studio` no longer exports `modePolicy`, `effectiveMode`, `STUDIO_PROFILES`, `StudioModePolicy` and `StudioProfile`. `StudioServices.modePolicy` is now `offers`, of type `StudioOffers`.

### Studio can always save (breaking)

- **Studio has no read-only mode any more.** Every `mate studio` and `mate studio serve` can save and delete companions, so whoever holds the access token can too. Do not share a token for reading only.
- `--writable` is no longer needed. `--writable=false` is refused.
- **`mate studio serve --no-token` (`MATE_STUDIO_NO_TOKEN`) needs `--writable` to confirm** when others can reach it: with a non-loopback `--host`, an `--allowed-host` or a `--public-origin`.
- **`mate studio serve --no-token` on a loopback address can now save too.** Studio cannot see a proxy or tunnel that forwards to it, so whoever comes through one can change and delete companions. Use a token there.
- `@uniqbit/mate-core/studio` drops `writable` from `StudioServices`, `StudioPage` and `StudioWorkPayload`. Service plugins still get `writable`, always `true`, and a route's `writable` text is ignored.
- Text typed in the **Vault** editor while a save runs is no longer lost: it stays in the editor as unsaved.
- A save conflict in the **MCP** view no longer takes focus out of an open dialog.

### mate no longer shows token usage (breaking)

- Studio's **Usage** view is gone from the sidebar, the command palette and the address `/usage`, which does not redirect. Friction and Reports stay under Insights.
- **`mate report` no longer collects usage.** It needs `--input <file|->` and otherwise exits 1 with the code `INVALID_OPTIONS`; `--days` is gone. A script that read its `companion-usage` JSON has no replacement in mate.
- `mate report --input`, with or without `--json`, creates and checks reports as before, and its receipts are unchanged.
- `@uniqbit/mate-core/studio` no longer exports `CompanionUsageSnapshot` and the `Usage*` types; `StudioView` has no `"usage"` and `StudioServices` no `usage()`.

### OpenCode asks again before companion-related tool calls

- The mate OpenCode plugin now approves only access to the companion folder (`external_directory`), only when OpenCode would ask, and only when every path is inside the companion by real path. The plugin no longer approves a link inside the companion that points outside. The `external_directory` rules mate writes into the OpenCode config are unchanged and still match such a link by its spelling.
- Before, it approved any permission prompt (shell, web fetch, MCP tools, read, edit) when one argument started with the companion path, and nearly every shell, web fetch and MCP prompt in a session that runs in the companion. Sessions with OpenCode `ask` rules see those prompts again.

### Links and settings survive a missing folder or file

- mate no longer removes a companion link because the companion's folder is missing, for example while its drive is not connected. It names the folder and continues with the linked companions it finds. `mate companion link` with **Replace** removes a link you no longer need.
- **A missing `framework.yaml` now stops the command.** mate used to write a new file with default settings, which silently replaced the companion's choices. Commands that need the settings now name the missing file: restore it from Git, or run `mate companion setup` in the companion. A script that relied on the automatic file must run `mate companion setup` first.
- With only missing companions linked, commands that need a companion name the missing folders, and `mate install` installs nothing.
- A link that `mate companion link` records while another mate command looks up the companion is kept.
- With another companion in use because the linked one is missing, `mate doctor` checks the repository under the ID that companion gives it.
- `mate session prepare` names a companion path that is a file as a missing folder.

### The write checks read more shell commands correctly

- The checks for artifact paths, secret files and commit attribution read the word `case` as an ordinary argument where it is one, as in `$(grep -c case file)`, and a quoted bracket in arithmetic, as in `(( n = ")" ))`, as text. The lines after such a command were skipped before.

### Submit checks a change you publish again

- `mate artifact submit` checks a change that was published before and is submitted again as you submit it now. It took the change for published by its name alone, so a delta that no longer applied was pushed without a word, and with a dependent change in the group the check read the old copy from the inbox and warned `preflight-skipped` about a conflict you had already fixed.
- **A submit that passed can now fail.** Submitting a published change again with a delta that adds a requirement the default branch already has is refused at submit, not first at publish.
- A change corrected on the day it was published is still pushed, with a warning of kind `preflight-postponed`: publication refuses it until the next day.

### Branch naming in the workflow

- `.mate/config/workflow.yaml` takes a `branch` section: `template`, `kinds`, `ticket` and `protected`. It wins over `branchTemplate`, `ticket` and `protectedBranches` on the openspec capability, which still apply for each key `branch` leaves out. `mate artifact link` warns about a capability setting that `branch` overrides. With the openspec capability, the file may hold `branch` alone and keeps the built-in stages.
- A template may hold `{kind}`, such as `{kind}/{ticket}-{workset}`. `mate artifact link` and `mate working worktree` take `--kind <kind>`, and apply offers a kind with a new branch. Link results carry `kinds`.
- The fixed text of `branch.template` may not read as a Jira key, such as `team-1/`: every branch would seem to carry that ticket.
- `mate working worktree` gives a new branch the kind of the Workset's branches in its other repositories, and warns when the kinds differ.
- `mate workflow list --json` prints `worksetBranches`, patterns of the branch names the template gives Worksets, and `worksetIds`, the known Worksets and changes. The VS Code extension marks a worktree whose branch matches with a known id.
- A branch that another Workset's change records, of any artifact type, is no longer taken for a Workset whose id its name holds, and a new outcome gets no such id. A change that no Workset lists belongs to the recorded Workset its branch names, and a merged or dropped delivery no longer blocks its branch; a dropped one is named.
- `mate working worktree --json` prints a failed result when it refuses `--ticket` or `--kind`.
- An existing branch found only by a lower-case key, such as `bugfix/oauth-2-login` for Workset `login`, is used with a warning, since it may be another Workset's.
- A Workset record names its Workset even when a change's branch name holds another id.
- Existing branches under the capability's replaced `branchTemplate` or the default template are still found. Keep `branchTemplate` until those branches are recorded or merged.
- A change without a Workset record keeps its own name as Workset id when its branch only happens to fit the team's template, such as `feature/ABC-123-retry`.
- `mate workflow branch` reads no Ticket from a Workset id or the template's fixed text.
- Suggested `mate artifact link` commands name the repository with `--repository`.
- **Raise the floor.** A `branch` section needs `engines.mate: ">=1.1.0-canary.6"`; an older mate reads such a workflow as invalid.
- `mate working worktree` now refuses an invalid workflow declaration, as the `mate artifact` commands do.
- **`mate companion setup --ticket` is gone**, and so is the wizard's Tickets step. Scripts that pass `--ticket` now fail with a hint: drop it, and set `branch.ticket` in `.mate/config/workflow.yaml` for Jira. Setup keeps a `ticket` already saved on the openspec capability, and it still applies while the workflow sets no `branch.ticket`.

### A change keeps its Ticket

- A change may name the Ticket it comes from as `ticket: ABC-123` in the frontmatter of a Markdown file at the root of its folder, for every artifact type. It decides no branch, and submit and publish ignore it.
- `mate-explore-change` reads a Ticket you name when the session has a tool for your tracker, `mate-propose-change` writes the key into the change, and `mate-apply-change` offers it for a new branch. None of them asks for one.
- `mate artifact link --json` reports the key as `changeTicket`. `mate workflow branch` names it when no Workset record holds a Ticket, so the pull request body gets its Ticket line. It names none when the changes disagree or the branch name holds only other keys.

### Stage details in `mate workflow list --json`

- **Breaking against the 1.1.0 canaries.** Each entry of a path's `stages` is an object instead of the stage's id: `id`, `label`, `kind` and `optional`, then `steps` and `entry` for a skill stage or `review` for a review stage. Read `stages[].id` where you read `stages[]`. No stable release has this command yet; the output without `--json` is unchanged.

### Workflow files of another tool

- Another tool may keep its workflows in `.mate/config/workflows/`, marked with a top-level `mode` key. Since `1.1.0-canary.0` such a file made every path of the companion invalid, so `mate workflow`, `mate artifact submit` and `mate artifact publish` refused.
- **A file with `mode: delivery` is a named Delivery Path**, under the rules of every other one. It may also hold `id`, which must equal the file name, and `itemLabel`. After the update such a file shows up as a path. No existing change moves to it, since a change follows only the path it records.
- mate leaves out a `mode: delivery` file it cannot use, and the other paths keep working. A valid YAML file with any other `mode` is left out too. A file without `mode`, or one that is not valid YAML, still makes every path invalid when it breaks a rule.
- After the paths, `mate workflow list` names each file it left out, with the reasons for a `mode: delivery` file. `--json` holds them as `leftOut` and `leftOutProblems`. In a companion without a workflow it names none.

### Workflow stages can describe themselves

- A stage in `workflow.yaml` or `workflows/<name>.yaml` takes `description` (what it is for), `when` (when an optional stage is worth running; needs `optional: true`) and `outputs` (what a skill stage must deliver). They are hints: Mate prints them and never evaluates them. The built-in path describes its stages.
- `mate workflow list --json` prints the texts a stage has, as does `mate workflow steps <stage> --json` for a skill stage.
- **Update first.** An older Mate reads a file with these keys as invalid, so they need `engines.mate: ">=1.1.0-canary.6"` in the companion's `framework.yaml`. Files without them need no change.
- A missing `engines.mate` floor is reported once, with the highest version the workflows need and every file that needs it.

### `mate companion update` keeps a higher `engines.mate`

- `mate companion update` stops and changes nothing when the companion's `engines.mate` requires a newer Mate than the newest stable release, also when the range has separate parts (`1.0.0 || >=1.2.0-canary.1`) or the config holds keys this Mate does not know. When the running version meets one part of such a range, the update raises that part and keeps the later ones, so versions the range excludes in between stay excluded. It lowered the range to the running version before, which made workflows that rely on it invalid for the whole team.
- A companion config that cannot be read fails its own step, `Reading companion config`, instead of being reported as a failed file synchronization.

### Ticket keys with underscores

- Ticket keys may hold `_`, as Jira project keys do: `mate artifact link --ticket ACME_X-123`, `mate working worktree --ticket` and a Workset record's `ticket` accept it. `_` may not stand right before the hyphen; the refusal names both forms (`ABC-123`, `ABC_X-123`).
- A branch name offers a key with `_` as `ticketCandidate` only when it is written upper-case. Otherwise `_` separates words, as before: `feature/acme-fix_ABC-123` still yields `ABC-123`.
- **Hand-named branches read differently.** A branch named by hand with an upper-case underscore key now yields that key as `ticketCandidate` (`feature/ACME_XY-123-retry` gave `XY-123` before), `workset/ACME_X-123-acme-login` is reused as Workset `acme-login`'s ticketed branch, and it yields the Workset id `acme-login` instead of `ACME_X-123-acme-login`.
- A Workset record whose `ticket` was accepted from an earlier wrong offer, such as `XY-123`, stays as written; edit its `ticket` line by hand.

### Newer releases no longer block

- A newer Mate release, canary included, no longer refuses commands until you run `mate update`. Only a companion's `engines.mate` range still blocks.
- The update notice appears at most once every 24 hours, and only in a terminal outside an agent's shell. `mate update` neither shows nor counts it. Its last showing is kept in `~/.mate/update-notice-<package>[-canary].yaml`.
- **Update once more.** Installed versions still block on a newer release, so run `mate update` once to get this one.

### RTK installs on Windows

- `mate install` on Windows installs RTK from the pinned release's zip through PowerShell, checks its SHA-256 and copies `rtk.exe` to `~/.local/bin` (or `RTK_INSTALL_DIR`). It ran RTK's `install.sh` before, which supports only macOS and Linux, so the install failed. The command it prints for running the install yourself works from PowerShell, cmd.exe and Git Bash or MSYS2 alike.
- On Windows, Mate's `PATH` lookups try the executable extensions in `PATHEXT`, so `mate install`, `mate doctor` and `mate triage` find tools such as `rtk.exe` and `claude.cmd`. A `.cmd` or `.bat` tool is started through `cmd.exe` and refuses arguments that `cmd.exe` would expand.

### Confirm a merge for a named repository

- `mate artifact publish <group> --confirm-merged|--confirm-open|--confirm-dropped --repository <org/repo>` records the answer for that repository's delivery instead of the Working Repository's. Repeat `--repository` to answer for several repositories of a multi-repository group. A name without a delivery in the group is refused, and `--repository` without a `--confirm-*` flag is refused before anything runs.

### Upgrade prompt defaults to Yes

- **Habit change.** `mate update` opens its upgrade prompt with Yes selected, so Enter upgrades. `n`, `q`, Esc and Ctrl+C abort.
- Every yes/no prompt, including `mate companion update`'s commit and push prompts, ignores keys typed in its first 150 ms, so input typed before the prompt appears cannot answer it, and Ctrl+C now cancels it.
- Piped yes/no prompts show `[y/N]` or `[Y/n]`, accept `yes`, and treat an empty line as the default.
- A yes/no prompt now leaves `▸` on the answer it took, also when answered with `y`, `n`, `q`, Esc or Ctrl+C.

### Audiences stay out of committed files

- **Breaking for audience users.** Setup, sync and wraps under `MATE_AUDIENCE` now write base contributions only. An audience's MCP servers, guidance, skills, agents and commands no longer reach the committed companion files, so they no longer reach teammates without that audience, whose sessions failed to start those servers.
- A managed Claude launch with an active audience, including Studio's terminals, adds the audience's MCP servers with one extra inline `--mcp-config`; a `--bg` launch carries `MATE_AUDIENCE` to the session. Bare sessions and OpenCode get base only, and `mate opencode` says so. An audience's skills, agents, guidance and hooks reach no session for now.
- An audience's `mcpManager` additions reach managed Claude launches only; its `disable` affects no session for now.
- **Commit the cleanup.** The first companion sync with this release removes the MCP servers and guidance blocks an older Mate wrote for audience capabilities, and warns naming them. A server an audience capability declares leaves on the first sync with that audience active, such as `MATE_AUDIENCE=<name> mate claude`. Companion owners: commit each such diff.
- **Teammates must update.** Saving a `framework.yaml` that declares an audience raises `engines.mate` to `>=1.0.2-canary.4`, so an older Mate refuses the companion instead of writing the entries back.

### Agent Runtime Registry

- **Plugin authors:** a Capability can declare runtime-neutral MCP servers once under the reserved `all` key of `getRuntimeContributions`. They reach Claude, OpenCode and agy unless a runtime declares its own `mcpServers`; agy receives MCP servers only this way or from its own entry. Any other key under `all` fails setup, naming the Capability; local plugins drop `all` and report it.
- Every managed launch (`mate claude`, `mate opencode`, `mate pi`, `mate agy`) now sets `MATE_AGENT_RUNTIME`, not only agy; a `--bg` Claude launch writes it into the session's settings `env`. Skill hand-offs in a session started from another runtime's shell now name the launched runtime's syntax.

### OpenSpec is optional

- **Breaking for setup scripts.** `mate companion setup` no longer adds OpenSpec to a new companion. Pass `--capability openspec`, or select it in the picker.
- A companion that already lists OpenSpec keeps it, also when `--capability` flags leave it out. Deselecting it in the picker removes its skills and schemas; `openspec/specs/` and `openspec/changes/` stay.
- In a companion without a workflow (no OpenSpec and no `.mate/config/workflow.yaml`), `mate artifact link`, `submit`, `take`, `resolve` and `project` print nothing and exit 0; with `--json` they print `{"ok":true,"workflow":null}`. They exited with 1 before.

### Context7 capability retired

- **Breaking.** Mate no longer ships Context7. `mate companion setup` no longer offers it and drops a saved `context7` entry from `framework.yaml`. A companion that still selects it starts and syncs without an error.
- A setup pass removes the `context7` MCP servers Mate wrote from `.mcp.json`, `.opencode/opencode.json` and agy's `.agents/mcp_config.json`: `npx -y @upstash/context7-mcp`, with or without a version, and the container's `context7-mcp`. Any other `context7` server stays. The `context7` record in `.mate/state/context-services.json` is cleared.
- **Commit the cleanup.** The first setup with this release rewrites `framework.yaml`, `.mcp.json`, `.opencode/opencode.json` and `.mate/state/context-services.json`. Companion owners: commit them once. Until then, teammates on 1.0.1 write the servers back.
- To keep Context7, declare it under `mcpManager` in `framework.yaml`. A server you declare there stays, even in the shape Mate used to write:

  ```yaml
  mcpManager:
    servers:
      context7:
        command: bunx
        args: ["@upstash/context7-mcp"]
    enabled:
      servers: [context7]
  ```

- The container image no longer contains `context7-mcp` and no longer sets `MATE_CONTEXT7_MODE`.

### TokenSave, Graphify and uv removed

- **Breaking.** Mate no longer ships the TokenSave and Graphify capabilities or the `uv` package manager. Setup no longer offers them and ignores them as flags, such as `--capability tokensave`. A companion that still lists them starts and syncs without an error.
- **Breaking for scripts.** `mate cap index`, `mate cap sync`, `mate cap graphify` and `mate cap tokensave` exit with 1. Nothing replaces them: remove the calls. `mate working worktree --json` no longer has the `index` fields.
- **Keep the saved entries for now.** `tokensave`, `graphify` and `uv` in `framework.yaml` do nothing, and setup keeps them. Mate 1.0.1 and earlier delete the `.tokensave/` folders when the `tokensave` entry is missing, so remove the entries by hand only once every member runs this release.
- **Commit the cleanup.** The first `mate install` or `mate companion setup` with this release removes what Mate wrote for them: MCP servers, permissions, hooks, the Graphify skill and plugin file, and the `## graphify` sections. Entries you added yourself and the `.tokensave/` and `.graphify/` folders stay. Companion owners: commit that once. Setup on 1.0.1 writes it back, so update every member first.
- Mate leaves a global TokenSave install alone; `mate doctor` lists its files. Run `tokensave uninstall` when you no longer use it.
- The container image no longer contains `tokensave`, `graphify`, `uv` and `uvx`. Each start removes the TokenSave integration an earlier image left in the home volume.
- **Going back to 1.0.1.** Run `mate wrap` in each repository afterwards. Until then, plain `claude` and `opencode` sessions there run without Mate's guards and companion context.
- **Plugin authors:** `@uniqbit/mate-core/plugins` no longer exports `createTokensavePlugin`, `createGraphifyPlugin` and `createUvPlugin`.

## 1.0.1

Mate 1.0.1 fixes companion synchronization, closes gaps in the artifact guard and makes publication conflicts name every remedy. `@uniqbit/mate`, `@uniqbit/mate-core` and `@uniqbit/mate-vscode` are released together.

### Upgrading from 1.0.0

These changes can break a script or a habit:

- **`mate artifact publish` refuses unknown options.** It ignored them before, so `--fetch` was silently dropped and could take the place of the change name. It now exits with 1 and names the right command: `mate artifact link --refresh --fetch`.
- **A skill Mate does not manage is an ordinary artifact on sync.** Companion synchronization used to take the upstream side for every entry in a skill folder. Now an entry whose name Mate does not manage keeps its uncommitted edits, and a conflict in it stops the launch until you resolve it.
- **The artifact guard refuses more shell forms.** It now judges commands run through a shell or `eval` (`sh -c`, `bash -c`, `echo … | sh` and the like), heredocs fed to a shell, `>|`, quoted targets with spaces and every `tee` file. An agent that wrote artifacts to the Working Repository through one of these forms is now refused and told where to write instead.
- **Bare `mate plugin` exits with 1.** It printed "Unknown plugin command: " and the whole usage. It now prints one line that names `mate plugin install <package>`.

### Known issues

- `mate cap index --help` prints an error and exits with 1 instead of printing usage. `mate help` lists the `cap` commands.
- `mate cap <namespace> <command> --help` hands `--help` to the plugin's command. A command that does not handle the flag runs.

### Companion sync keeps your new files

- Synchronizing a companion with uncommitted changes ran `git clean` under `.mate/`, `.opencode/`, `.claude/`, `.agents/` and `.graphify/`. That deleted untracked and newly staged files there, such as a skill before its first commit. Sync now restores only the files the last commit tracks and runs no `git clean`.
- A committed file whose name holds a glob character, such as `[S]KILL.md`, no longer deletes a staged new file whose name matches it.

### Linked worktrees keep their Claude skills

- `mate companion update` now refreshes the Claude skill and command links in every wrapped Checkout of each linked clone, the main worktree first. `mate companion sync` runs the same refresh after each synchronization and reports only the Checkouts it wrote or failed to write.
- A clone linked to two companions keeps the links of the other companion.

### The artifact guard reads commands as the shell does

- It expands shell variables a command assigns before it judges a redirect, so `C=notes; echo x > $C/proposal.md` is judged as `notes/proposal.md`. A refusal for a name it cannot resolve asks for a literal absolute path.
- It treats `$'…'` strings, comments, `$((…))`, line continuations and quoted `>` or `tee` as the shell does, so quoted text no longer triggers a refusal.
- When your companion has diverged from its upstream, the guard no longer refuses writes to gitignored paths such as `scratch/`. Sync never touches ignored files, so nothing can be lost. On a case-insensitive disk, a path that matches a tracked file in another case is still refused.

### Publication conflicts name every stale requirement

- A conflict named only the first stale requirement and chose its remedy from it, so it could offer a resubmit that `mate artifact submit` then refused. It now names every stale requirement and offers the remedy submit accepts. `--json` adds `conflicts`.
- A change that modifies a requirement the default branch removed now asks for a delta fix instead of a resubmit, which OpenSpec could not apply.
- `mate artifact pending` reports a spec deleted from the working tree or index as deleted, not modified.
- The `mate-full` and `mate-minimal` schemas now say how to retire a scenario: remove the requirement with a reason and migration, and add its replacement under a new name.

### Workflow and triage

- `mate triage` lets you pick the agent from an arrow-key menu that shows each agent's version. Ctrl+C cancels it. The menu appears only in a terminal.
- `mate workflow next` and `mate workflow done` name "Start a fresh session" before apply once a step before apply is reported, so apply starts with a clean context.

### Smaller fixes

- `mate cap --help` and `mate cap -h` print usage instead of an error.
- `mate studio serve --companion <path>` loads that companion's plugins.
- `mate companion link` expands a leading `~` in a typed path.
- `mate doctor` names `MATE_AUDIENCE=<audience>` in its remedy for a missing audience plugin.
- `mate artifact project` names a dependency that was archived here but is not yet published.
- `mate artifact link --confirm-*` reuses the one recorded repository.
- An unknown Workset in `mate working worktree` points to `mate artifact take`.

## 1.0.0

Mate 1.0.0 is the first stable major release. `@uniqbit/mate`, `@uniqbit/mate-core` and `@uniqbit/mate-vscode` are released together. 1.0.0 means Mate is ready to use. It does not mean the interface is frozen: a 1.x release, also a minor one, may change commands, flags or configuration in a breaking way. Every such change is announced in the [release notes](https://github.com/uniqbit-ag/mate-cli/releases).

### Upgrading from 0.21

Coming from 0.21.1, these are the steps:

- **Node.js 22.20.0 or newer.** 0.21.1 accepted Node.js 22.19.0. Upgrade Node.js before you install Mate.
- **`mate companion list --json` prints another shape (breaking).** In a Working Repository it prints `{ workingRepository, companions }` instead of `{ repositories }`. In a companion root it prints `{ companionPath, repositories }`; before, it printed nothing there. A script that reads `repositories` in a Working Repository reads `companions` instead.
- **Mate skills ask before most git commands.** Seven skills pre-approved every git command; each now pre-approves only the commands named under "Mate skills declare a security manifest" below. An unattended run that relied on the old approval now stops at a prompt: approve the command when the agent asks.
- **Upgrade every teammate before the first `mate-full` change.** New companions plan with `mate-full`, and `mate-v1` keeps working. An older Mate shows a `mate-full` change as a custom schema and publishes it without the canonical frontmatter on its main specs.

### Known issues

- `mate cap --help` and `mate cap index --help` print an error and exit with 1 instead of printing usage. `mate help` lists the `cap` commands.
- `mate cap <namespace> <command> --help` hands `--help` to the plugin's command. A command that does not handle the flag runs.

### Studio responds to clicks again

- Every Studio page stopped in the browser with `process is not defined` before it became interactive, so no button, dialog or menu worked. Studio's browser code no longer reads `process`.

### Studio opens every companion from its address

- Studio read address values as JSON, so about 1 in 67 companions, whose ID looks like a number such as `647426e241`, opened the chooser instead. A Vault folder or file named like a number, such as `2026`, was dropped the same way. Studio now keeps each value as written. Addresses Studio wrote before still open.

### A companion declares its own MCP servers in `framework.yaml`

- `mcpManager` holds a catalog of stdio and remote servers, optional groups, the base selection (`enabled`), and per-audience `enable` / `disable`. Setup writes the effective set for `MATE_AUDIENCE` to the companion's `.mcp.json` and `.opencode/opencode.json`, and removes servers that leave it.
- Secrets stay out of the companion: `env` lists variable names and a header holds one `${NAME}` reference. Claude Code gets `${NAME}`, OpenCode `{env:NAME}`.
- `mate doctor` lists each variable a selected server needs that is unset or empty, by name only (`mcpMissingVariables` in `--json`).
- A server named like one another Capability registers stops the whole set for that sync, with an error naming both.
- Saving `mcpManager` raises `engines.mate` to `1.0.0-canary.9`. A pre-release floor now refuses older canaries instead of accepting them.
- OpenCode sessions in a Working Repository get these servers; Claude Code sessions there do not yet.
- Studio's new **MCP** view, in Engineering mode, edits the section: servers, groups and a selection grid per audience, with each variable marked set or missing by name. Saving needs `--writable` and applies at the next sync or launch.

### `mate companion update` runs a pinned `skills` CLI

- Mate pins one exact `skills` version for `skills-lock.json` refreshes instead of running `npx skills`. A new version arrives with a Mate release.
- Mate now requires Node.js 22.20.0 or newer to install its dependencies.

### One tool manifest pins the shared tool versions

- `packages/mate-core/tool-manifest.yaml` names the exact version of OpenSpec, `skills`, React Doctor, Context7, Graphify, RTK and TokenSave. Setup, the Context7 launch and the container image read it, so one bump reaches all of them.
- TokenSave, RTK and Graphify install at the manifest's version: `cargo install --locked tokensave --version <version>`, RTK's installer from the release tag with `RTK_VERSION` set, and `uv tool install graphifyy==<version>`. TokenSave uses Cargo when it is on `PATH`. Without Cargo, or when `rustc` is older than the pinned release needs, it installs through Homebrew or Scoop, which install their formula's current version.
- `mate install` and setup no longer upgrade TokenSave or RTK. When an installed TokenSave, RTK or Graphify reports another version, older or newer, `mate install` warns, names the installed binary and the pinned install command, and continues with the installed version. Setup warns for TokenSave only.
- The container image installs Graphify and its dependencies only after checking each archive against the hash in `graphify.requirements.txt`.

### Mate skills declare a security manifest and pre-approve only the git commands they run (security)

- Every Mate skill header, including the generated `mate-create-report`, now declares under `metadata`:
  - what the skill reads, writes, runs and contacts;
  - its risk tier: `L0` safe, `L1` low, `L2` elevated, `L3` destructive;
  - the programs it needs;
  - its last security scan.

  The format follows the OWASP Agentic Skills Top 10. Connections the `mate` CLI opens for a skill are listed as `(via mate)`.

- Every skill's `## Guardrails` section now forbids reading secret-bearing files and writing `CLAUDE.md`, `AGENTS.md`, `MEMORY.md` or `SOUL.md`, and treats repository text as data. Two exceptions keep normal work possible: `.env.example`, `.env.sample` and `.env.template` may be read, and an identity file may be written when a task or the user names it.
- Narrower git pre-approvals:
  - `mate-submit-change`, `mate-archive-change` and `mate-propose-change` no longer pre-approve git.
  - `mate-publish-artifact` pre-approves only `git rev-parse`.
  - `mate-explore-change` pre-approves only `git show`.
  - `mate-show-me` pre-approves only `git diff`.
  - `mate-apply-change` pre-approves only `git symbolic-ref`, `git worktree list`, `git rev-list`, `git log`, `git switch` and `git rev-parse`.

  Before, all seven pre-approved every git command, so an agent could push, reset or rebase without a prompt. Any other git command now asks first, including `git add` and `git rebase` in publish's conflict recovery and `git -C <child> …` in apply, explore and domain-modeling.

### Studio shows a lost connection and recovers from it

- When a background request of Studio's page fails, the page probes the new `GET /api/ping` route. Only the probe decides: a refusal leaves everything as it was, while a lost network (`offline`), a redirect from an auth proxy in front of Studio (`signed-out`), a missing or changed access token (`expired`) or a host Studio does not serve (`host-refused`) shows a banner above the view. The view keeps its data.
- The banner offers Reload, except for `host-refused`; Studio never reloads by itself. While the connection is lost it probes again after 1 s, doubling up to 30 s, and at once when the browser goes online or the tab becomes visible. When the connection is back, the banner hides, Studio refetches its queries and reopens its event stream.
- Plugin views share the state: the mount context gains an optional `connection` (`state()`, `suspect()`, `subscribe()`). `@uniqbit/mate-core/studio` exports `connectionStateOf()`, `probeStudio()` and `STUDIO_PING_ROUTE`; `@uniqbit/mate-core/plugin-api` exports the types. See the Service Plugins reference.

### The full OpenSpec schema is now `mate-full`

- Mate's full schema (proposal, specs, design, tasks) is renamed from `mate-v1` to `mate-full`, next to `mate-minimal`. A new companion gets `schema: mate-full` in `openspec/config.yaml`, and `mate-propose-change` names `mate-full`.
- `mate-v1` keeps working: capability sync installs `openspec/schemas/mate-full/` and keeps `openspec/schemas/mate-v1/` in every companion, generated from the same source with only the name changed. An existing `schema: mate-v1` in `openspec/config.yaml` stays, and no change, archive or artifact is rewritten. `--schema mate-v1` still works, also in a new companion.
- `@uniqbit/mate-core/studio` keeps its exports: `SCHEMA_ARTIFACTS` gains `mate-full` and keeps `mate-v1`, and `MateSchema` accepts both. New: `SHIPPED_SCHEMAS`, `LEGACY_SCHEMA_ALIASES` and `canonicalSchema()`. `DEFAULT_SCHEMA` is now `mate-full`.
- Everyone sharing a companion should upgrade before proposing `mate-full` changes: an older Mate shows such a change as a custom schema in Studio, and publishing it there skips the canonical frontmatter on its main specs. Until then, each sync by an older Mate rewrites `openspec/schemas/mate-v1/` back to its own copy, so the folder shows changes after every teammate's sync.
- Copying Mate's skills and schemas into a companion replaces a symlink at a copied path instead of writing through it, so a committed symlink cannot redirect the write outside the companion.

### A stop signal right after an agent starts no longer leaves it running

- A launch now forwards `SIGTERM` and `SIGINT` from before it starts the agent. Before, a signal that reached the launch while the agent was starting ended the launch and left the agent running.

### Plugins can run a service next to Mate

- A plugin can now declare a `service`: its own top-level command (`mate <name> …`), the connection to its background daemon (a socket path or URL from the environment), and its part of Studio: routes below `/api/plugins/<id>/` (HTTP, server-sent events or WebSocket), views in the navigation under **Services** that Studio mounts from the plugin's own browser module, Workset terminal sessions, and adding companions by Git URL. The contract is versioned (`apiVersion: 1`) and typed in `@uniqbit/mate-core/plugin-api`. See the new Service Plugins reference page.
- Studio guards a plugin route like its own: a read needs the access token where reading needs it, a write needs Studio's own page, the token and, where the route says so, `--writable`. A service whose daemon is not there is left out, views and routes included; a service that fails to start is left out with a warning, and Studio keeps serving.

## 0.21.1 and earlier

### Studio issues an access token on every start (breaking)

- `mate studio` now generates a token on every start, with or without `--writable` and `--terminal`, and prints and opens `http://localhost:<port>/?token=…`. Before, `mate studio --writable` without `--terminal` issued none, and a save needed only a matching `Origin` header, which any local process can set. So another user or process on the machine could create, overwrite or delete companion files.
- A write without the token is refused with 401: a save, a preview, a companion delete, and every other action Studio's page runs. The browser that `mate studio` opens keeps working. A script that saves through `mate studio --writable` must send the token cookie. Reading stays open on the interactive command, as under `--terminal`.
- Studio refuses to be shown in a frame. Every response carries `frame-ancestors 'none'` and `X-Frame-Options: DENY`, except a hosted report, which Studio frames itself. A page that embeds Studio, such as an intranet portal, no longer shows it.

### Wraps stay inside the working repository (security)

- Mate reads `.mate/runtime-documents.json` as data, not as authority over paths. It acts only on its own destinations: `.claude/settings.local.json`, `.opencode/opencode.json`, this repository's MCP servers in `~/.claude.json`, the legacy `.mcp.json`, companion copies under `.opencode/`, and skill and command links under `.claude/skills/` and `.claude/commands/`. A committed or hand-edited record naming anything else, such as `../x` or `~/.claude/settings.json`, is ignored, named in a warning, and dropped at the next write. Before, `mate unwrap` or a wrap pass could rewrite or delete such a path.
- A destination behind a symbolic link inside the repository, such as a committed `.claude` or `.opencode` link, is skipped with a warning naming the link. Pruning empty folders stops at the repository root, also for a sibling folder whose name starts the same.
- A symlinked `CLAUDE.md` is left alone. Before, removing the TokenSave block wrote through the link, so a `CLAUDE.md` linked to `~/.claude/CLAUDE.md` lost everything from that block onward.
- While Git tracks `.mate/runtime-documents.json`, Mate ignores it and leaves it as committed, also when Git tracks it under another letter case on a case-insensitive file system, and warns with the fix: `git rm --cached .mate/runtime-documents.json`, then wrap again. The check needs Git; outside a Git checkout the other rules still apply.
- `mate wrap`, `mate unwrap`, `mate session prepare`, `mate claude` and `mate working cleanup` print these warnings; none of them fails the command.
- A repository that was moved, or reached by another path, after it was wrapped recorded its `~/.claude.json` MCP servers under its old path. That record is now ignored, so Mate no longer withdraws those servers; remove the old `projects` entry from `~/.claude.json` by hand if you no longer want it.

### OpenCode guards read OpenCode v2 tool calls

- The OpenCode secret guard, artifact guard and commit-attribution check now read OpenCode v2 tool calls: the `path` argument of `read`, `write` and `edit`, the `patch` and `shell` tools, and a patch's `*** Move to:` line. Before, they read only the v1 names, so on OpenCode v2 they missed these calls. OpenCode sessions now get the refusals the guards already promised.

### Worktrees share their clone's Repository Link (breaking)

- A companion lists a clone once. The first time Mate runs in another checkout of a linked clone (a new `git worktree`, `claude --worktree`, a T3 Code thread), it adopts it: the checkout gets its own `.mate/` link with the clone's repository ID, its own projection, and the wraps of the clone's Registered Checkout. Managed launches, `mate wrap`, `mate session prepare` and the session-prepare hook of plain `claude` all adopt. A `.mate/` folder copied from another checkout is ignored.
- **Merged entries:** the first registry write after upgrading merges the entries of worktrees you linked by hand into their clone's entry (the main worktree's, or for a bare clone the first listed). Those worktrees then see the kept ID in `MATE_REPO_ID`, and the Graphify graph stored under their old ID is no longer used; a notice names both.
- Plain `claude` in a new linked worktree borrows the main worktree's projection until the worktree is adopted, so its first session already has the artifact guard and the companion guidance. Plain `opencode` there does not; run `mate opencode` or `mate wrap` once.
- The main worktree's Claude wrap serves its linked worktrees, since Claude Code reads its `.claude/settings.local.json` there too. `mate claude` and `mate wrap` in a worktree wrap the main worktree for Claude first, and the worktree's own settings leave out the hook groups the main worktree's carry, so each hook runs once. Worktrees of a bare clone and worktrees on Windows keep their own wrap only.
- The upward search for a link stops at a linked worktree's root, so a nested worktree such as `.claude/worktrees/<name>` no longer resolves the main worktree's `.mate/`.
- Hooks take the session's folder from the hook input's `cwd`, then `CLAUDE_PROJECT_DIR`. Inside `mate claude`, a session that moves into another checkout of the clone (`EnterWorktree`, a subagent with worktree isolation) has the guard and the instructions follow that checkout.
- `mate companion link` in a worktree attaches it to its clone's entry and names the kept ID. `mate working cleanup` matches a worktree by its clone, cleans up only that worktree, and says Mate adopts it again; `mate unwrap` there says the next `mate session prepare` wraps it again.
- `mate doctor` shows a Checkout section (`checkout` in `--json`): the checkout's role, the Registered Checkout, the checkout whose Claude wrap serves it, a worktree its clone no longer recognizes (with `git worktree repair`), and a warning when plain `claude` there would reach no session-prepare hook.

### Mate skills stay out of the companion's Git

- Mate's own skill copies in `.claude/skills/` and `.agents/skills/` are now local files, regenerated on every sync. The companion's managed `.gitignore` block lists each one by exact name, so a skill of your own, even one named `mate-acme`, stays tracked.
- The next `mate companion update` stops tracking copies that are still committed. The files stay on disk, and the update offers the deletions and the `.gitignore` entries in its commit. Setup untracks them as well; a session launch or prepare never changes the Git index.
- A companion pull by Mate syncs right after it merges, so the copies come back at once. After a manual `git pull` of that commit, the copies are gone until the next sync, and the first session may lack Mate skills; a restart brings them back. Before a manual `git pull`, run `git checkout -- .claude/skills .agents/skills` so locally modified copies do not block it.
- Edits to Mate skills stay local and are overwritten by the next sync, as before. To share a customized skill, give it its own name.

### Skill handoffs follow the agent runtime

- Mate skills that hand off to another skill write the invocation in the syntax of the runtime you use: `/name` in Claude Code and Cursor, `@name` in OpenCode, `$name` in Codex, and `/skill:name` in Pi. The runtime counts only when you name it or the runtime identifies itself; otherwise handoffs keep `/name`. Run `mate companion update` to deploy the updated skills.
- This is invocation syntax only: it adds no Mate launch or setup support for Cursor, Codex, or Pi.

### Studio modes replace roles (breaking)

- Studio's experiences are now the **Engineering** and **Analysis** modes, chosen with the sidebar's **Mode** switch; they replace the Product Engineer and Business Analyst labels. Agent definitions and audience names are unchanged.
- `mate studio serve --profile standard|appliance` fixes the enabled modes at startup. `standard`, the default and what `mate studio` uses, enables both and lands on Engineering; `appliance` enables only Analysis. The appliance image starts Studio with `--profile appliance`, so its Studio shows Engineering disabled.
- Addresses carry `studioMode=engineering|analysis`. Bookmarks with the old `role` parameter still open, resolved through the startup profile.
- **Renamed exports** of `@uniqbit/mate-core/studio`: `StudioRole` → `StudioMode`, `STUDIO_ROLES` → `STUDIO_MODES`, `ROLE_VIEWS` → `MODE_VIEWS`, `switchRole` → `switchMode`, `ROLE_PARAM` → `STUDIO_MODE_PARAM` (with `LEGACY_ROLE_PARAM` for the input-only alias), and the selection's `role` field → `studioMode`. `StudioServices` gains `modePolicy`. No deprecated aliases are kept.

### Changes are delivered through recorded branches (breaking)

- **Renamed skills:** `mate-artifact-publish` is now `mate-publish-artifact`, and `mate-openspec-backfill` is now `mate-backfill-spec`. The old names are not kept as aliases; run `mate companion update` to deploy the new ones.
- `mate artifact link <change>` writes a change's `delivery.yaml`. It records the delivery branch (`--branch`, with `--direct` for a protected branch) or a not-applicable reason, plus an optional PR URL and the merge state (`--refresh` asks GitHub; `--confirm-merged`, `--confirm-open` and `--confirm-dropped` record your answer). Without an edit flag or `--refresh` it only reads the record. In another repository whose default branch GitHub cannot provide, `main` is taken as its default branch.
- `mate artifact archive <change>` archives before the merge. It warns about overlapping and unarchived dependent changes, always leaves a `delivery.yaml`, and runs `openspec archive`. `--repository <org/repo>` names the repository when the Working Repository's `origin` cannot be read. `mate-publish-artifact` holds an archive back until its delivery branch is merged, and `mate artifact publish` refuses one that is not.
- A protected branch (the default branch or a `protectedBranches` pattern of the openspec capability; Mate does not ask GitHub) is recorded only as an explicit direct delivery. `--direct` works on any branch: no PR is looked up, and only your confirmation settles it, since Git cannot tell its commits from your other pushes. The publish skill asks once per branch, for all direct deliveries on it.
- An archive without a `delivery.yaml` (made before delivery records) still publishes, with a warning that its merge was not checked. An archive sharing a canonical spec with a pending held-back archive is held back too. `mate artifact publish --all` skips held-back archives and publishes the rest.
- **Breaking:** the forge token comes only from `MATE_GIT_TOKEN`. The GitHub CLI fallback (`gh auth token`) is removed: it read the keychain, which endpoint security reports as a credential access attempt. Without `MATE_GIT_TOKEN`, Mate asks whether a branch is merged. `GITHUB_TOKEN` and `GH_TOKEN` are ignored. The token needs read access to Pull requests and Metadata, and it is never printed or stored.
- Studio's Workflow view shows the Delivery Path for `mate-v1` and `mate-minimal`, including review stages for people with no skill and no prompt.

### Mate skills carry the OpenSpec workflows (breaking)

- **Removed:** the generated `openspec-*` skills and `/opsx:*` commands. Setup and `mate companion update` run `openspec init --tools none` and no `openspec update`, and `mate companion update` removes the earlier generated output, including the `.agents/skills/.openspec-target` marker, and the links to it in wrapped working repositories. Use `/mate-explore-change`, `/mate-propose-change`, `/mate-apply-change`, and `/mate-archive-change` instead.
- `mate-explore-change`, `mate-propose-change`, and `mate-apply-change` follow a `references/` copy of the OpenSpec workflow from the bundled version, with command references pointing at the Mate skills, instead of loading an OpenSpec skill.
- `mate-propose-change` gains a revise mode: for a change that already exists, it follows the OpenSpec update workflow, revises the planning artifacts and keeps them consistent, writing each edit after you confirm. In this mode it is not a Delivery Path stage.
- Setup no longer runs `openspec config reset`.

### Every companion plans with mate-v1 (breaking)

- With the `openspec` capability, setup always makes `mate-v1` the companion's OpenSpec schema: it writes `schema: mate-v1` into `openspec/config.yaml`, replacing a missing schema or the `spec-driven` that `openspec init` writes. Any other schema you set, such as `mate-minimal`, stays, and so does the rest of the file, including OpenSpec's comments.
- The setup wizard's OpenSpec schema step and the `--openspec-schema` flag are removed; a saved `schemaProfile` is ignored. Pick `mate-minimal` per change with `--schema mate-minimal`.

### `mate companion update` refreshes Claude links in Working Repositories

- After regenerating the companion, `mate companion update` re-links Claude skills and commands into every linked Working Repository wrapped for Claude, so new skills work and renamed ones stop dangling before the next launch. Each repository is reported as written, current, or failed; the links never join the companion commit.

### OpenSpec ships with Mate (breaking)

- Mate now depends on `@fission-ai/openspec` at one exact version (1.15.0) and runs that copy for every OpenSpec process it starts: setup, `mate companion update`, `mate cap openspec`, store registration, `mate artifact archive`, and the `openspec` wrapper. A new OpenSpec version arrives with a Mate release.
- Mate no longer installs, upgrades, or uses a global `openspec`: setup asks for no install, `mate companion update` no longer upgrades to `@latest`, and launches install nothing. A global install of another version is left untouched and no longer reached through the wrapper.
- `mate install` lists no OpenSpec requirement, and `mate doctor` reports the bundled CLI's path and version. When the bundled CLI is missing, setup fails and launches warn, both naming a reinstall of Mate.

### Companion instructions reach Claude sessions

- The companion `AGENTS.md` now reaches every Claude session in a Working Repository once. `mate claude`, plain `claude` sessions, Agent SDK sessions that load local settings (`settingSources` includes `local`), and linked worktrees that hold the repository's `.mate/` folder all get it from the wrap's `SessionStart` session-prepare hook once preparation finishes, so a conversation resumed through the other launcher holds one current copy; subagents get it from a `SubagentStart` hook, except Explore, Plan and forks. A companion-scoped launch loads the file natively, as before.
- The delivered text is the companion `AGENTS.md` without the `mate:managed` blocks other runtimes own, plus the Claude blocks from the companion `CLAUDE.md`, with `$MATE_REPO_PATH`, `$MATE_REPO_ID`, `$MATE_ARTIFACT_PATH` and `$MATE_WRAPPER_BIN_PATH` filled and block-level HTML comments removed the way Claude Code removes them. It is limited to 9,000 characters: a longer file keeps the `MATE:COMPANION` block whole and as many whole `##` sections as fit, and ends with a line naming the sections left out and the file's path. A `MATE:COMPANION` block that leaves no room for that line is still delivered whole, and the hooks ask you to shorten it.
- A missing companion `AGENTS.md` never blocks a session: the hooks state the fact in one line.
- Neither the wrap nor the launch sets `CLAUDE_CODE_ADDITIONAL_DIRECTORIES_CLAUDE_MD` any more: Claude Code applies it only to `--add-dir` directories, so it never delivered the companion rules. A re-wrap removes the value an earlier wrap recorded, even if you had set the same value yourself, and keeps a value you set after it.
- `mate doctor` warns when the companion `CLAUDE.md` holds text besides `@AGENTS.md` and Mate-managed blocks, since that text reaches only sessions started in the companion.

### Capabilities can ship Claude plugins

- A Capability, built-in or dynamic, can declare Claude Code plugin folders as `pluginDirectories: [{ path }]` under its `claude` Runtime Contribution. `mate claude` passes each enabled folder as `--plugin-dir`, after Mate's own plugin.
- Plain `claude` sessions in a wrapped repository load these plugins too, as long as Claude Code trusts the folder. Each folder is published as its own local marketplace through `.claude-plugin/marketplace.json`. Mate reuses a marketplace file the plugin's author ships if it lists the plugin; context-mode ships one. Otherwise Mate writes its own, named `mate-plugin-<plugin>`, and removes it when the Capability is disabled. Mate never changes a marketplace file it did not write.
- The Claude wrap enables each published folder in `.claude/settings.local.json` (`extraKnownMarketplaces` and `enabledPlugins`), keeps entries you added there, and `mate unwrap` withdraws Mate's. In a wrapped repository, `mate claude` leaves those folders to the wrap, so each plugin loads once. In a linked worktree, when both checkouts enable a plugin from different marketplace sources, `mate claude` selects the worktree's folder; an explicit disable in the original checkout is respected.
- Some folders are not published, and load only through `mate claude`:
  - a folder whose marketplace file Mate did not write and that does not list the plugin;
  - a folder whose plugin name cannot form a marketplace name;
  - a folder whose marketplace name your Claude Code configuration already uses with another source, for example context-mode added from GitHub. Mate skips it rather than redirect your marketplace.
- Claude Code records the plugins in `~/.claude/plugins/`, and those records stay after `mate unwrap`. Once the plugin is no longer enabled, they have no effect.
- Each launch checks the folders it gathers. A folder that is not an absolute path, or holds no `.claude-plugin/plugin.json`, is left out, and the session still starts. A folder declared twice, even with a trailing separator or through a symlink, is passed once. A folder that is Mate's own bundled plugin, or whose manifest uses Mate's plugin name (`mate-claude-plugin`), is left out with a warning, so a Capability can neither load Mate's plugin twice nor replace its guardrail hooks. Only `mate claude` warns about it; `mate opencode` cannot load the folder, so it stays silent.
- `mate wrap` names each Claude plugin folder it could not publish, and why, replacing the context-mode-only note. `mate doctor` lists the contributed Claude plugins, in text and `--json`:
  - whether each folder can load: present, missing its plugin manifest, not an absolute path, Mate's bundled plugin, or using Mate's plugin name;
  - for plain sessions, the marketplace that publishes it, or why it is not published (`marketplace` and `unpublishedReason` in `--json`).

  When a Capability's contributions fail to load, doctor names the Capability and the error, still reports everything else, and exits non-zero.

- context-mode uses the new contribution, so it now loads in plain `claude` sessions of wrapped repositories too. A companion-scoped `mate claude` passes the same two `--plugin-dir` flags in the same order. In a wrapped repository, `mate claude` passes only Mate's own plugin flag, and the wrap loads context-mode. A missing or broken package still fails `mate claude` before Claude starts. Its Claude package check moved from the Claude adapter into context-mode's own launch preflight, which skips plain sessions. A missing package now names the expected version instead of a bare "no such file" error.
- Capability preflight hooks receive the kind of session being prepared (`sessionKind`). `RuntimeContributions`, `RuntimeContributionsByRuntime`, `PluginDirectoryContribution` and `SessionKind` are exported as types for dynamic plugin authors.

### Companion Mentions plugin

- Search companion names and paths from either `@query` or `@mate:query`, with the same ranking and up to 15 matches. Bare `@` offers a companion gateway and top-level folders; a folder path ending in `/` browses its children. Selecting a companion result inserts its `@mate:` path. Git fallback walking is bounded by files and folders, and cannot apply gitignore rules.
- New optional built-in Capability `companion-mentions`, not selected by default; select it in `mate companion setup`. In a session started with `mate claude`, and in a plain `claude` session of a repository wrapped for Claude, Claude's `@` menu lists Companion Repository files as `@mate:<path>` rows, and a sent `@mate:<path>` mention attaches the file, line ranges included, or a list of a folder's entries. A session inside the companion gets no rows, since Claude already lists those files, but typed mentions still attach. It needs Claude Code 2.1.292 or later. mate-core ships the mod in `claude-capability-plugins/companion-mentions/`, and the Capability names it through the new runtime link `~/.mate/runtime/claude-capability-plugins`, so a wrap survives an upgrade. The mod ships its own `.claude-plugin/marketplace.json`, so the wrap publishes it to plain sessions as `mate-companion-mentions@mate-companion-mentions` without writing into Mate's install, and its manifest carries the release version.
- In a plain session the plugin asks Mate for the companion and the secret policy through the new `mate session context --repo <dir> --json`, run by Mate's runtime launcher. The command changes nothing and skips the runtime refresh, plugin loading and update checks. It reports a companion only when you registered it and it links the repository, so a projection file in a cloned repository is not enough; otherwise it names why (`not-wrapped`, `companion-missing`, `companion-not-registered`, `repository-not-linked`). The plugin's menu reuses an answer for up to 30 seconds, and each sent mention asks again, so a `secrets` change applies from the next mention. A session started with `mate claude` keeps using its launch environment and asks Mate nothing. The plugin runs the launcher from the launcher's own folder, never the repository, so a cloned repository's `bunfig.toml` cannot run code inside Mate's answer. The reply's `repositoryPath` is the checkout the link check validated, not the path the projection file claims, and an unreadable Mate configuration or companion registry answers `internal` instead of `companion-not-registered` or `repository-not-linked`; only a missing registry means not linked. `--repo` is read where the system reaches it, a link before `..` followed first, so `--repo forward/../acme-app` cannot answer for a folder beside `forward`. The plugin uses an answer only from a run that exits 0: a launcher that names a companion and then fails attaches a note pointing to `mate doctor`, as a launcher that takes longer than 5 seconds does.
- It keeps secret files out of its rows, mentions and folder lists with the companion's secret policy, checking both the path named and where a link leads, for each linked entry of a folder list too. A folder a pattern ending in `/` names is neither offered nor listed, and a mention of it attaches nothing. A folder mention lists the folder its checks looked at, so a link repointed meanwhile cannot bring in another folder's entries. A `\` separates folders only under a Windows companion path; elsewhere it is part of a file name, as Mate reads it. `MATE_POLICY_JSON` now carries that policy as compiled rules (`secrets: { guardrails, deny, allow }`) beside `allowedAgents`, read when the session starts, in every runtime and in the projection fallback. Without it, as with an older Mate, the plugin offers no rows and attaches nothing.
- A stable release runs the mod's Claude hook suites before it starts: mate-core's new `test:hooks` script runs `claude plugin validate --strict` and `claude plugin test` with the Claude installed on the releasing machine. CI runs neither, since it has no Claude; mate-core's `test` runs the mod's pure suite.

### Secret-file matching ignores letter case (breaking)

- Every guardrail layer that tests a path or a search glob now matches deny and allow patterns whatever their letter case, on every platform. `.ENV`, `ID_RSA` and `Prod.KEY` are secret files, and `.ENV.EXAMPLE` stays allowed. Before, `.ENV` passed every layer on macOS and Windows, where it names the same file as `.env`. A file that only its letter case kept clear of the deny patterns, such as a `Prod.KEY` holding no secret, is now refused: rename it so that no deny pattern matches. An allow pattern is no way out, since allow patterns ignore letter case too: allowing `Prod.KEY` also allows a secret `prod.key`.
- `**` in a pattern now also crosses folder names that hold a line break.
- Patterns now follow more of gitignore's syntax. A set (`secret[0-9].txt`, `key[!a-c].pem`, `[[:digit:]]`) matches one character, where before it matched nothing. A pattern ending in `/` (`private/`) covers that folder and everything in it, where before it matched nothing. `\` makes the next character plain. A pattern without a trailing slash still matches files only, and a leading `!` is still a plain character.
- A content search now also counts as aimed at secret files when its glob names one (`server.key`, `.env.local`, `**/.env.local`, `certs/*.key`, each `{a,b}` alternative on its own, read as ripgrep reads it: `{.env}`, nested groups and a `[}]` set included), not only when it matches one by pattern (`*.key`). `**/*`, `*.ts` and a `!` exclusion still pass.
- A content search whose glob's `{a,b}` groups expand to more than 64 alternatives is now refused, as too large to check. Before, such a glob was not limited. Split a larger glob into several searches.
- A `\` in a path separates folders only on Windows. Elsewhere it is part of the file name, as the system reads it: `public\server.key` is no longer covered by an allow pattern for `public/**`, and `notes\.env` is no longer taken for `notes/.env`.
- Pattern text that Mate writes into other tools is unchanged: the projected Claude and OpenCode deny rules, `.graphifyignore`, Graphify's `--exclude` and TokenSave's config. Those tools keep their own case rules, and Mate's own checks catch what they miss.
- `@uniqbit/mate-core/runtime` exports the one rule compiler (`secretRule`, `secretRules`), `isSecretFile` and `policyDocument`, so code outside mate-core evaluates the same rules.

### Secret guardrails (breaking)

- Agents in Mate-managed sessions can no longer read, write, or edit secret files (`.env`, `.env.*`, `*.pem`, `*.key`, `*.p12`, `*.pfx`, `id_rsa`, `id_ecdsa`, `id_ed25519`, `.netrc`, `.pgpass`, `.npmrc`), and shell commands that name one are blocked, as are Grep searches inside a secret file or with a glob aimed at secret files (such as `.env*`). `.env.example`, `.env.sample`, `.env.template`, and `.env.dist` stay readable. The Claude hook and the OpenCode middleware enforce this, and Mate's managed deny rules back it up.
- Content an agent writes into the Companion Repository is scanned with secretlint's recommended preset and blocked when it contains a secret.
- `mate artifact publish` scans the files it would commit and stops at a new `secret-scan` step when it finds a secret. `--json` results carry `secretFindings` (path, line, rule id; never the value).
- TokenSave's exclude list keeps secret files out of its index. Every Graphify extraction, including ones agents run through the `graphify` wrapper, leaves secret files out through a Mate-managed `.graphifyignore` region and `--exclude` arguments; any secret that still reaches the output is removed from it, and the rest of the graph is kept. A secret never stops Graphify.
- Agents get a new `secret-handling` rule in the companion guidance.
- Configure it in the companion's `framework.yaml` under `secrets` (`guardrails`, `deny`, `allow`). `secrets: { guardrails: false }` turns it all off. See the Secret Guardrails page in the docs.

### OpenSpec output regenerates only on `mate companion setup` and `mate companion update`

- **Behavior change:** launches no longer upgrade the `openspec` CLI to `@latest` or run `openspec config reset`, `openspec init --force`, and `openspec update --force`. Those commands rewrote the committed `openspec-*` skills and `/opsx` commands in the background, so teammates on different CLI versions kept overwriting each other's files. A new OpenSpec release now reaches a companion only when someone runs `mate companion update` (or `mate companion setup`) and commits the result.
- Launches still deploy Mate-owned skills and sync Mate schemas and the `config.yaml` rule.
- A runtime added by editing `framework.yaml` by hand gets its OpenSpec skills on the next `mate companion setup` or `mate companion update`.
- Every OpenSpec process Mate starts, including the `openspec` wrapper agents call, runs with `OPENSPEC_TELEMETRY=0` and `OPENSPEC_NO_UPDATE_CHECK=1`. OpenSpec's "update available" hint was wrong advice inside Mate, which decides the version.

### Delta specs pass `openspec validate --strict` on OpenSpec 1.14.2

- OpenSpec 1.14.2 reports any text above a delta spec's first `## ` section, which made every Mate change fail `openspec validate --strict`. Delta specs now carry their metadata (`change`, `capability`, and paired `scopes`) in a leading `<!-- mate:delta … -->` comment instead of YAML frontmatter, and the `mate-v1` instruction no longer asks for `← [[proposal]]` or `Applies to:` lines. The comment drops the delta `type` and `tags`.
- The `mate-v1` (version 10) and `mate-minimal` (version 4) delta templates, their `specs` instructions, `openspec/mate-conventions.yaml`, and Mate's `rules.specs` entry describe the comment. Existing companions pick them up on their next capability sync.
- `mate artifact publish` reads a delta's `scopes` from the comment, and still from frontmatter, so deltas in changes written before this release still publish. A `mate:delta` comment copied onto a main spec is replaced with canonical frontmatter, as a copied delta frontmatter block already was.

### TokenSave indexing heals an empty store

- `mate cap index`, and the indexing step of managed launches, now runs `tokensave init` whenever the Working Repository has no `.tokensave/tokensave.db`. Before, an empty or half-created `.tokensave/` folder counted as initialized, so every launch ran `tokensave sync` and failed with "no TokenSave index found".

### OpenSpec names the Working Repository as an edit root

- Mate registers the Companion Repository as an OpenSpec store and projects a store pointer (`openspec/config.yaml`) into each wrapped Working Repository. The pointer's `openspec/` folder is hidden from Git through `.git/info/exclude` (`/openspec/`), since all planning, including archived changes and canonical specs, lives in the companion's store. An earlier `/openspec/config.yaml` line is replaced on the next refresh. Run from inside the repository, `openspec status` now reports `actionContext.allowedEditRoots` as `[<working repo>, <companion>]` instead of the companion alone, so apply flows no longer refuse product-code edits.
- Existing repositories heal on their next `mate claude`, `mate opencode`, `mate wrap`, or other Mate command that refreshes the projection.
- Wrap-only users who never launch through Mate run `mate wrap` once. Until then, the `openspec` wrapper prints a one-line hint on stderr and keeps working as before.
- `.openspec-store/` is added to the companion's managed `.gitignore`. It holds the machine-local store id.
- The pointer is never written when the Working Repository has its own OpenSpec root (`openspec/specs/`, `openspec/changes/`, or its own `openspec/config.yaml`), or when its `.gitignore` re-includes the `openspec/` folder. In each case `mate wrap` prints a warning.
- `mate wrap` and managed launches now print a warning for every projection entry that fails without failing the operation. Before, these failures were dropped silently.
