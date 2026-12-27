import { spawnSync } from "node:child_process";
import fs from "node:fs/promises";
import path from "node:path";

import type { CompletionShell } from "../src/cli/completion/shells";

export interface TestShell {
  /** The name `TEST_REQUIRED_SHELLS` uses. */
  id: string;
  shell: CompletionShell;
  command: string;
}

/** Every shell a completion script is tested in; `/bin/bash` is bash 3.2 on macOS. */
const SHELLS: readonly TestShell[] = [
  { id: "bash", shell: "bash", command: "bash" },
  ...(process.platform === "darwin"
    ? [{ id: "bash-3.2", shell: "bash", command: "/bin/bash" } as const]
    : []),
  { id: "zsh", shell: "zsh", command: "zsh" },
  { id: "fish", shell: "fish", command: "fish" },
  { id: "pwsh", shell: "powershell", command: "pwsh" },
  ...(process.platform === "win32"
    ? [{ id: "powershell", shell: "powershell", command: "powershell" } as const]
    : []),
];

const required = new Set((process.env.TEST_REQUIRED_SHELLS ?? "").split(","));

function runs({ shell, command }: TestShell): boolean {
  const args = shell === "powershell" ? ["-NoProfile", "-Command", "exit 0"] : ["-c", "exit 0"];
  return spawnSync(command, args, { stdio: "ignore" }).status === 0;
}

/** The shells to test here. One that `TEST_REQUIRED_SHELLS` names stays, so its tests fail when it is missing. */
export const testShells: readonly TestShell[] = SHELLS.filter(
  (shell) => required.has(shell.id) || runs(shell),
);

const MARK = "=== ";

/** Each driver loads the script `$1`, then prints `=== ` and `name<tab>text` lines per command line. */
const DRIVERS: Record<CompletionShell, { file: string; source: string; args: string[] }> = {
  bash: {
    file: "driver.sh",
    args: ["--noprofile", "--norc"],
    source: `source "$1"; shift
for line in "$@"; do
  echo "${MARK}"
  COMP_WORDS=($line)
  case "$line" in *" ") COMP_WORDS+=("") ;; esac
  COMP_CWORD=$((\${#COMP_WORDS[@]} - 1))
  _mate_completion
  # readline offers file names itself when the function offers nothing.
  if [ "\${#COMPREPLY[@]}" = 0 ] && complete -p mate | grep -q -- "-o default"; then
    COMPREPLY=($(compgen -f -- "\${COMP_WORDS[COMP_CWORD]}"))
  fi
  for name in "\${COMPREPLY[@]}"; do printf '%s\\t\\n' "$name"; done
done
exit 0
`,
  },
  zsh: {
    file: "driver.zsh",
    args: ["-f"],
    source: `compdef() { : }
_describe() {
  local item
  for item in "\${(@P)4}"; do
    [[ "\${item%%:*}" == "$current"* ]] && print -r -- "\${item%%:*}"$'\\t'"\${\${item#*:}:#$item}"
  done
  return 0
}
_files() { local file; for file in "$current"*(N); do print -r -- "$file"$'\\t'; done; return 0 }
source "$1"; shift
for line in "$@"; do
  print -r -- "${MARK}"
  words=(\${=line})
  [[ "$line" == *" " ]] && words+=("")
  CURRENT=\${#words}
  _mate_completion
done
exit 0
`,
  },
  fish: {
    file: "driver.fish",
    args: ["--no-config"],
    source: `source $argv[1]
for line in $argv[2..-1]
    echo "${MARK}"
    complete -C "$line"
end
`,
  },
  powershell: {
    file: "driver.ps1",
    args: ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-File"],
    source: `. $args[0]
foreach ($line in ($args | Select-Object -Skip 1)) {
    "${MARK}"
    foreach ($match in (TabExpansion2 $line $line.Length).CompletionMatches) {
        "$($match.CompletionText)$([char]9)$($match.ToolTip)"
    }
}
`,
  },
};

/** What `shell` offers for each of `lines` in the folder `cwd`, after it loaded `script`. */
export async function completions(
  { shell, command }: TestShell,
  script: string,
  lines: readonly string[],
  cwd: string,
  scratch: string,
): Promise<Map<string, { name: string; text: string }[]>> {
  const driver = DRIVERS[shell];
  const driverPath = path.join(scratch, driver.file);
  const scriptPath = path.join(scratch, shell === "powershell" ? "script.ps1" : "script");
  await fs.writeFile(driverPath, driver.source);
  await fs.writeFile(scriptPath, script);
  const run = spawnSync(command, [...driver.args, driverPath, scriptPath, ...lines], {
    cwd,
    encoding: "utf8",
  });
  if (run.status !== 0 || run.stderr) {
    throw new Error(`${command} exited with ${run.status}: ${run.error ?? run.stderr}`);
  }
  const blocks = run.stdout.replaceAll("\r", "").split(`${MARK}\n`).slice(1);
  return new Map(
    lines.map((line, index) => [
      line,
      (blocks[index] ?? "")
        .split("\n")
        .filter(Boolean)
        .map((row) => {
          const [name = "", text = ""] = row.split("\t");
          return { name: name.replace(/^\.[\\/]/, ""), text };
        }),
    ]),
  );
}
